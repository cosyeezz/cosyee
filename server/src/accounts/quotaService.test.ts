import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { guestEngines } from './guestEngines.js';
import { quotaAdviceUntil, type UsageInfo } from '@cosyee/shared';
import { suggestSessionAccount } from './quotaAdvice.js';
import { credFileIn } from './codebuddy-env.js';
import { CodeBuddyAccounts, readAccountCred } from './codebuddy.js';
import { CodexAccounts } from './codex.js';
import { AgyAccounts } from './agy.js';
import { PiAccounts } from './pi.js';
import { KirocliAccountSource } from './kirocli-env.js';
import { DshAccounts } from './dsh.js';
import { claudeIdentityHash, localHash } from '../account.js';
import { Accounts } from './index.js';
import { sanitize, StateStore } from '../workspaces.js';
import { Scheduler } from '../scheduler/engine.js';
import { fetchVmQuota, fetchIsolatedClaudeQuota, type VmQuotaBridge } from '../usage.js';
import { AccountService } from './account-service.js';
import { AccountSnapshotIndex } from './account-snapshot.js';
import { AccountDatabase } from './database.js';
import { isolatedAccountsRoot } from './isolated.js';
import { isolatedBinding, quotaBinding } from './quota-binding.js';
import { QuotaService } from './quotaService.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
const key = { family: 'claude', id: 'sub1' } as const;
const vmPlacement = { place: 'vm', vmId: 'unit-vm' } as const;
const hostPlacement = { place: 'host' } as const;
const sample = (at: number): UsageInfo => ({ at, limits: [
  { kind: 'weekly', percent: 12, severity: 'normal', resetsAt: null, shares: [{ model: 'M', percent: 5 }] },
  { kind: 'scoped', model: 'M', percent: 5, severity: 'normal', resetsAt: null },
] });
const event = { type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'seven_day', utilization: 0.42, status: 'rejected' } };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers();
});
function publishGuest(db: AccountDatabase) {
  const txId = 'test-guest-login';
  db.reserveGuest({ engine: 'claude', vmId: vmPlacement.vmId, accountId: key.id, txId, operation: 'login' });
  db.prepareGuest(txId, { label: '', identityHash: localHash({ uuid: 'first', emailHash: null })! });
  db.write([{ op: 'publishGuest', txId, generation: 1 }]);
}

// 升级前的 vm: 采样仍需验证；只注入历史观测，不能让旧目录重新登录或发起采集。
async function historicalSample(db: AccountDatabase, id: string, dir: string) {
  const target = { ...key, id };
  const row = db.get(target)!;
  const binding = await isolatedBinding(dir, row.identityHash);
  expect(binding).toBeTruthy();
  const at = Date.now();
  return !!db.write([{ op: 'observe', key: target, generation: row.generation, value: {
    at, login: { status: 'loggedIn' }, quotaBinding: binding, quota: { kind: 'claude', info: sample(at) },
  } }]);
}

async function subscription(mode: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-quota-bind-'));
  for (const name of ['COSYEE_HOME', 'COSYEE_ACCOUNTS_DIR', 'CLAUDE_CONFIG_DIR', 'HOME', 'USERPROFILE']) vi.stubEnv(name, path.join(root, name));
  vi.stubEnv('PATH', root);
  const store = new StateStore(path.join(root, 'state.json'));
  await store.load();
  const db = store.accountDb;
  const scheduler = new Scheduler();
  const main = new Accounts({ store, running: () => 0, stop: async () => {}, onChanged: () => {}, resolveClaude: () => null,
    guestStatus: async () => ({ loggedIn: true, identityHash: localHash({ uuid: 'first', emailHash: null }) }) });
  const historical = mode === '历史隔离';
  const isolated = historical || mode === '隔离';
  const dir = path.join(isolated ? isolatedAccountsRoot('claude') : process.env.COSYEE_ACCOUNTS_DIR!, key.id);
  fs.mkdirSync(dir, { recursive: true });
  const identity = (id: string) => fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: id } }));
  const credential = (n: string) => fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'synthetic-only-' + n } }));
  identity('first'); credential('1');
  if (isolated && !historical) publishGuest(db);
  else db.write([{ op: 'add', family: key.family, ...(isolated ? vmPlacement : hostPlacement), account: {
    id: key.id, dir, label: '', createdAt: 1, ...(historical && { identityHash: localHash({ uuid: 'first', emailHash: null })! }),
  } }]);
  let change = false, pushed = false, broadcasts = 0;
  const usage = vi.fn(async (): Promise<UsageInfo | null> => { if (change && mode === '采集中换') replace(); return sample(Date.now()); });
  const replace = () => {
    change = false;
    if (mode === '身份文件读取失败') return fs.renameSync(path.join(dir, '.claude.json'), path.join(dir, 'unavailable'));
    if (mode === '同时换' || mode === '只换身份') identity('second');
    if (mode !== '只换身份') credential('22');
  };
  const source = { isLoggingIn: () => false, supportsSnapshotRefresh: () => false, refreshSnapshot: async () => false };
  const accounts = new AccountService({ db, scheduler, occupied: () => false,
    running: () => { if (change && mode === '投影中换') replace(); return 0; },
    broadcast: m => { broadcasts++; if (m.delta.upserts.some(a => a.id === key.id && quotaAdviceUntil(a.quota) === null)) pushed = true; },
    families: () => new AccountSnapshotIndex(db.snapshot()).snapshot().families,
    sources: { claude: main, agy: source, codex: source, pi: source, codebuddy: source, dsh: source },
    usage,
    record: () => {}, balance: async () => null, cleanupKiro: async () => 'retry' });
  cleanup.push(async () => {
    accounts.stop(); await scheduler.shutdown(); main.dispose(); store.closeAccounts();
    expect(path.dirname(root)).toBe(path.resolve(os.tmpdir()));
    expect(path.basename(root)).toMatch(/^cosyee-quota-bind-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const quota = new QuotaService(accounts, () => Date.now());
  if (!isolated) await vi.waitFor(() => expect(db.get(key)?.generation).toBe(2));
  else await db.directoriesReady();
  const collect = () => historical ? historicalSample(db, key.id, dir) : accounts.collectQuota(key, isolated ? 1 : 2, true);
  expect(await collect()).toBe(true);
  const web = () => quotaAdviceUntil(accounts.snapshot().rows.find(a => a.id === key.id)!.quota);
  if (!isolated) {
    expect(web()).not.toBeNull();
    expect(quota.peek(key).querySucceeded).toBe(true);
  }
  pushed = false;
  return { store, dir, db, main, accounts, quota, usage, credential, collect, web, replace, broadcasts: () => broadcasts,
    start: () => { change = true; }, changed: () => !change, pushed: () => pushed };
}

it('普通额度读取不复核本机绑定，建议读取才识别凭据改写', async () => {
  const { accounts, credential } = await subscription('本机');
  credential('changed');
  expect(accounts.quotaSource(key)?.row.quota).not.toMatchObject({ bindingLost: true });
  expect(accounts.quotaSource(key, true)?.row.quota).toMatchObject({ bindingLost: true });
});

it.each([false, true])('连续十次轮末，改写无关字段：%s；续期只补采一次，失败仍退避', async rewrite => {
  const { dir, db, quota, usage, credential, web, broadcasts } = await subscription('轮末');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000);
  quota.peek(key);
  const file = path.join(dir, '.claude.json');
  const read = vi.spyOn(fs, 'readFileSync');
  const revision = db.revision, before = broadcasts();
  const turn = () => quota.get(key, { turn: true });
  usage.mockClear();
  for (let i = 1; i <= 10; i++) {
    if (rewrite) fs.writeFileSync(file, JSON.stringify({ launches: i, projects: 'x'.repeat(i), oauthAccount: { accountUuid: 'FIRST', displayName: String(i) } }));
    expect((await turn()).querySucceeded).toBe(true);
    expect(quota.peek(key).querySucceeded).toBe(true);
    expect(web()).not.toBeNull();
  }
  expect(usage).toHaveBeenCalledTimes(0);
  expect(read.mock.calls.filter(([f]) => f === file)).toHaveLength(rewrite ? 10 : 0);
  expect(db.revision).toBe(revision);
  expect(broadcasts()).toBe(before);
  const now = Date.now() + 1000;
  clock.mockReturnValue(now);
  credential('22');
  expect((await turn()).querySucceeded).toBe(true);
  for (let i = 0; i < 10; i++) await turn();
  expect(usage).toHaveBeenCalledTimes(1);
  clock.mockReturnValue(now + 1000);
  credential('333');
  usage.mockResolvedValueOnce(null);
  expect((await turn()).querySucceeded).toBe(false);
  clock.mockReturnValue(now + 30_999);
  await turn();
  expect(usage).toHaveBeenCalledTimes(2);
  clock.mockReturnValue(now + 31_000);
  expect((await turn()).querySucceeded).toBe(true);
  expect(usage).toHaveBeenCalledTimes(3);
});

it('公开身份只随身份文件变化重读，改凭据不重读，非身份改写不推送', async () => {
  const { dir, db, quota, credential, broadcasts } = await subscription('缓存');
  const file = path.join(dir, '.claude.json');
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000);
  const before = broadcasts(), revision = db.revision;
  const read = vi.spyOn(fs, 'readFileSync');
  fs.writeFileSync(file, JSON.stringify({ oauthAccount: { accountUuid: 'first', displayName: 'changed' } }));
  expect(quota.peek(key).querySucceeded).toBe(true);
  expect(quota.peek(key).querySucceeded).toBe(true);
  expect(db.revision).toBe(revision);
  expect(broadcasts()).toBe(before);
  credential('renewed');
  expect(quota.peek(key).querySucceeded).toBe(false);
  expect(read.mock.calls.filter(([f]) => f === file)).toHaveLength(1);
});

it('公开身份文件变化后读取报错不能沿用缓存', async () => {
  const { dir, quota, web } = await subscription('读失败');
  const file = path.join(dir, '.claude.json');
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000);
  expect(quota.peek(key).querySucceeded).toBe(true);
  fs.appendFileSync(file, ' ');
  const read = fs.readFileSync;
  vi.spyOn(fs, 'readFileSync').mockImplementation((f, options) => {
    if (f === file) throw new Error('读取失败');
    return read(f, options);
  });
  expect(quota.peek(key).querySucceeded).toBe(false);
  expect(web()).toBeNull();
});

it.each(['{}', '{'])('公开身份缺失或损坏时停荐：%s', async data => {
  const { dir, quota, web } = await subscription('身份缺失');
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000);
  expect(quota.peek(key).querySucceeded).toBe(true);
  fs.writeFileSync(path.join(dir, '.claude.json'), data);
  expect(quota.peek(key).querySucceeded).toBe(false);
  expect(web()).toBeNull();
});

it.each(['同时换', '只换凭据', '只换身份', '身份文件读取失败', '采集中换', '投影中换', '续期'])('真实订阅原址%s：历史可见，两端停荐直到完整重采', async mode => {
  const { db, accounts, quota, collect, web, replace, start, changed, pushed } = await subscription(mode);
  start();
  if (mode === '采集中换') {
    const previous = db.get(key)!.observation!.quota.fullAt;
    await new Promise(r => setTimeout(r, 5));
    await collect();
    expect(db.get(key)!.observation!.quota.fullAt).toBe(previous);
  }
  else if (mode === '投影中换') db.write([{ op: 'patch', key, patch: { label: 'changed' } }]);
  else replace();
  expect(changed()).toBe(true);
  if (mode === '投影中换') { await Promise.resolve(); expect(pushed()).toBe(true); }
  if (mode === '续期') accounts.noteUsage(key.id, sample(Date.now()), 2);
  expect(quota.peek(key).querySucceeded).toBe(false);
  expect(web()).toBeNull();
  expect(quota.peek(key).windows.length).toBeGreaterThan(0);
  expect(pushed()).toBe(true);
  if (mode === '续期') {
    await new Promise(r => setTimeout(r, 5));
    expect(await collect()).toBe(true);
    expect(web()).not.toBeNull();
    expect(quota.peek(key).querySucceeded).toBe(true);
  }
});

function fixture(vm: boolean | 'legacy' = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-quota-synthetic-'));
  expect(path.dirname(root)).toBe(path.resolve(os.tmpdir()));
  expect(path.basename(root)).toMatch(/^cosyee-quota-synthetic-/);
  vi.stubEnv('COSYEE_HOME', root);
  const db = new AccountDatabase({ file: ':memory:' });
  const scheduler = new Scheduler({ now: Date.now });
  const dir = path.join(vm ? isolatedAccountsRoot('claude') : root, key.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'unit' } }));
  fs.writeFileSync(path.join(dir, '.credentials.json'), 'synthetic');
  const at = Date.now() - 200_000;
  if (vm === true) publishGuest(db);
  else db.write([{ op: 'add', ...(vm ? vmPlacement : hostPlacement), directoryPlace: vm ? 'vm' : 'host', family: 'claude', account: { id: key.id, label: '', dir, createdAt: 1 } }]);
  db.write([{ op: 'observe', key, generation: 1, value: { at, login: { status: 'loggedIn' }, quotaBinding: vm ? undefined : quotaBinding(db.get(key)!), quota: { kind: 'claude', info: sample(at) } } }]);
  const source = { isLoggingIn: () => false, supportsSnapshotRefresh: () => true, refreshSnapshot: async () => false };
  const claude = { isLoggingIn: vi.fn(() => false), observeStatus: async () => true, currentUsageGeneration: (id: string) => db.get({ ...key, id })?.generation };
  const usage = vi.fn<ConstructorParameters<typeof AccountService>[0]['usage']>(async () => sample(Date.now()));
  const record = vi.fn();
  const balance = vi.fn(async () => ({ used: 2, limit: 8, subscription: null, resetsAt: null }));
  const accounts = new AccountService({ db, scheduler, running: () => 0, occupied: () => false, broadcast: () => {},
    families: () => new AccountSnapshotIndex(db.snapshot()).snapshot().families,
    kiroRuntime: id => id === 'hostkiro' ? { proxy: 'ready', credential: 'unknown', kirocliInstalled: false }
      : { proxy: 'stopped', credential: 'unknown', kirocliInstalled: false, vm: { loggedIn: true } },
    sources: { claude, agy: source, codex: source, pi: source, codebuddy: source, dsh: source },
    usage, record, balance, cleanupKiro: async () => 'retry' });
  cleanup.push(async () => { accounts.stop(); await scheduler.shutdown(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { dir, db, scheduler, source, accounts, service: new QuotaService(accounts, () => Date.now()), usage, record, balance, claude, at };
}

it('Agy VM 未登记身份且无绑定时只显示历史', () => {
  const { db, accounts, service } = fixture();
  const target = { family: 'agy', id: 'quota021' } as const;
  const dir = path.join(isolatedAccountsRoot('agy'), target.id), at = Date.now();
  db.write([{ op: 'add', ...vmPlacement, directoryPlace: 'vm', family: target.family, account: { id: target.id, dir, label: '', createdAt: 1 } },
    { op: 'observe', key: target, generation: 1, value: { at, login: { status: 'loggedIn' }, quota: { at,
      groups: [{ name: 'test', buckets: [{ window: 'weekly', percent: 42, severity: 'normal', resetsAt: at + 3600000 }] }] } } }]);
  expect(service.peek(target).windows[0].usedPercent).toBe(42);
  expect(suggestSessionAccount('other', 'agy', undefined, [{ backend: 'agy', id: target.id }], () => ({}), k => service.peek(k))).toBeNull();
  expect(quotaAdviceUntil(accounts.quotaSource(target)!.row.quota)).toBeNull();
});

it.each(['.logged-out', '.logout-origin.json'])('CodeBuddy 退出标志 %s 即时撤销双端积分建议', marker => {
  const { db, accounts, service } = fixture();
  const target = { family: 'codebuddy', id: 'cb01' } as const;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-cb-bind-')), at = Date.now();
  cleanup.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
  const file = credFileIn(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ account: { uid: 'unit1', type: 'personal' }, auth: { accessToken: 'unit', refreshExpiresAt: at + 99999999 } }));
  db.write([{ op: 'add', place: 'host', directoryPlace: 'host', family: target.family, account: { id: target.id, dir, label: '', createdAt: 1, identityHash: readAccountCred(dir).uidHash! } }]);
  db.write([{ op: 'observe', key: target, generation: 1, value: { at, login: { status: 'loggedIn' },
    credits: { credits: 73, total: 100, used: 27, at, groups: [] }, quotaBinding: quotaBinding(db.get(target)!) } }]);
  const pick = () => suggestSessionAccount('other', 'codebuddy', undefined, [{ backend: 'codebuddy', id: target.id }], () => ({}), k => service.peek(k));
  expect(pick()?.remainPct).toBe(73);
  fs.writeFileSync(file + marker, '{}');
  if (marker === '.logged-out') expect(readAccountCred(dir).loggedIn).toBe(false);
  expect(pick()).toBeNull();
  const row = accounts.quotaSource(target)!.row;
  expect('credits' in row && quotaAdviceUntil(row.credits, true)).toBeNull();
});

it('缺代次能力时不接受局部事件和完整采集', async () => {
  const { claude, service, usage, db, at } = fixture();
  Reflect.deleteProperty(claude, 'currentUsageGeneration');
  service.noteClaudeEvent(key.id, event, at + 1, 1);
  await service.get(key, { turn: true });
  expect(usage).not.toHaveBeenCalled();
  expect(db.get(key)?.observation?.quota.fetchedAt).toBe(at);
});

it('公开身份两秒内不复用，稳定后缓存最多 512 项', async () => {
  const { dir } = await subscription('缓存');
  const file = path.join(dir, '.claude.json');
  const read = vi.spyOn(fs, 'readFileSync');
  claudeIdentityHash(dir);
  expect(read.mock.calls.filter(([f]) => f === file)).toHaveLength(1);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10000);
  const dirs = Array.from({ length: 513 }, (_, i) => path.join(dir, String(i)));
  for (const d of dirs) { fs.mkdirSync(d); fs.copyFileSync(file, path.join(d, '.claude.json')); }
  read.mockClear();
  for (const d of dirs.slice(0, 512)) expect(claudeIdentityHash(d)).toBeTruthy();
  claudeIdentityHash(dirs[0]);
  expect(read).toHaveBeenCalledTimes(512);
  claudeIdentityHash(dirs[512]); claudeIdentityHash(dirs[0]);
  expect(read).toHaveBeenCalledTimes(514);
});

it('Kiro 主会话与委派轮末共用 Claude 账号键，十次通知只查询、记账一次', async () => {
  const { db, service, balance, usage, record, at } = fixture();
  const target = { ...key, id: 'hostkiro' };
  db.write([{ op: 'add', place: 'host', directoryPlace: 'host', family: target.family, api: { kind: 'kiro' },
    account: { id: target.id, label: '', dir: path.join(os.tmpdir(), 'cosyee-quota-synthetic', target.id), createdAt: 1 } }]);
  db.write([{ op: 'observe', key: target, generation: 1, value: { at, login: { status: 'loggedIn' } } }]);
  await new Promise(resolve => setImmediate(resolve));
  for (let i = 0; i < 10; i++) service.kiroTurnEnd(target.id);
  await vi.waitFor(() => expect(record).toHaveBeenCalledOnce());
  service.kiroTurnEnd(target.id);
  service.kiroTurnEnd(key.id);
  await Promise.resolve();
  expect(balance).toHaveBeenCalledOnce();
  expect(usage).not.toHaveBeenCalled();
  const snapshot = service.peek(target);
  expect(snapshot.windows[0]?.usedPercent).toBe(25);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(snapshot.sampledAt! + 61_000);
  service.kiroTurnEnd(target.id);
  await new Promise(resolve => setImmediate(resolve));
  expect(balance).toHaveBeenCalledOnce();
  clock.mockReturnValue(snapshot.sampledAt! + 180_000);
  service.kiroTurnEnd(target.id);
  await vi.waitFor(() => expect(record).toHaveBeenCalledTimes(2));
  expect(balance).toHaveBeenCalledTimes(2);
});

function syncCalls(match: (file: string) => boolean) {
  const calls: string[] = [];
  for (const name of Object.keys(fs).filter(n => n.endsWith('Sync'))) {
    const original = Reflect.get(fs, name);
    if (typeof original !== 'function') continue;
    vi.spyOn(fs as unknown as Record<string, (...a: unknown[]) => unknown>, name).mockImplementation((...a) => {
      if (typeof a[0] === 'string' && match(a[0])) calls.push(name);
      return original(...a);
    });
  }
  return calls;
}

it('隔离订阅用异步身份观测采集历史，不同步读取身份或凭据', async () => {
  const { dir, main, quota, usage, collect } = await subscription('隔离');
  const calls = syncCalls(file => file.includes('engine-isolated'));
  expect(usage).toHaveBeenCalledOnce();
  expect(quota.peek(key).windows.length).toBeGreaterThan(0);
  expect(main.currentUsageGeneration(key.id)).toBeUndefined();
  await collect();
  const rows = main.list().list.map(a => ({ backend: 'claude' as const, id: a.id }));
  const pick = await quota.advice([key.id], peek => suggestSessionAccount('other', 'claude', undefined, rows,
    k => main.validateTarget(k.id).ok ? {} : undefined, peek));
  expect(calls).toEqual([]);
  expect(main.validateTarget(key.id)).toEqual({ ok: true, dir: null });
  expect(pick?.account).toBe(key.id);
});

it.each(['codex', 'agy', 'codebuddy', 'pi', 'dsh', 'claude', 'api', 'kiro', 'kirocli'] as const)('各族目录门禁：%s', async kind => {
  const { store, db, main, quota, accounts, dir } = await subscription('本机');
  const family = kind === 'api' || kind === 'kiro' || kind === 'kirocli' ? 'claude' : kind;
  const deps = { store, running: () => 0, stop: async () => {}, onChanged: () => {}, resolveAgy: () => 'mock',
    resolveCodex: () => ({ execPath: 'mock', rawPath: 'mock', installKind: 'npm' as const }), baseHome: () => path.join(dir, 'default'), resolveDsh: () => 'mock',
    resolveCodeBuddy: () => 'mock', localCredFile: () => path.join(dir, 'local'), resolvePi: () => ({ rawPath: 'mock', cliJs: 'mock', pkgRoot: dir, installKind: 'npm' as const }) };
  const manager = family === 'codebuddy' ? new CodeBuddyAccounts(deps) : family === 'codex' ? new CodexAccounts(deps)
    : family === 'agy' ? new AgyAccounts(deps) : family === 'pi' ? new PiAccounts(deps) : family === 'dsh' ? new DshAccounts(deps) : null;
  const id = 'gate01', target = { family, id } as const, home = path.join(dir, id);
  fs.mkdirSync(home);
  const gate = deferred<string>();
  vi.spyOn(fs.promises, 'realpath').mockImplementationOnce(() => gate.promise);
  db.write([{ op: 'add', family, place: 'host', api: kind === 'kirocli' ? { kind: 'kiro' } : kind === 'api' || kind === 'kiro' ? { kind } : undefined,
    account: { id, dir: home, label: '', createdAt: 1, ...(family === 'pi' && { provider: 'openai', authType: 'apiKey' as const }) } },
    { op: 'observe', key: target, generation: 1, value: { at: Date.now(), login: { status: 'loggedIn' } } },
    { op: 'active', family, id }]);
  const calls = syncCalls(file => file.startsWith(home));
  const check = async () => {
    const rows = manager ? manager.list({ probe: false }).list : main.list().list;
    const ref = manager ? manager.accountFor(id) : main.validateTarget(id).ok ? id : null;
    if (manager) await expect(manager.switchTo(id)).rejects.toThrow(/核验|运行位置不符/);
    if (manager instanceof CodeBuddyAccounts) expect(manager.listRaw().some(a => a.id === id)).toBe(false);
    if (kind === 'kirocli') {
      const candidate = { id, dir: home, label: '' };
      const source = new KirocliAccountSource({ listKiroAccounts: () => [candidate], placeOf: () => db.placeOf(target), credentialState: () => 'ok' });
      expect(source.displayHome(candidate)).toBeNull();
      expect(source.activeAccount()).toBeNull();
      expect(source.accountFor(id)).toBeNull();
    }
    main.codebuddyMainAccounts(); main.listKiroAccounts();
    expect(quota.peek(target).querySucceeded).toBe(false);
    const observe = vi.spyOn(main, 'observeStatus');
    expect(await accounts.collectQuota(target, 1, true)).toBe(false);
    expect(observe).not.toHaveBeenCalled();
    observe.mockRestore();
    expect(calls).toEqual([]);
    expect(ref).toBeNull();
    const requiresLogin = kind in guestEngines && db.selectedPlace(target) === 'vm';
    expect(rows.find(a => a.id === id)).toMatchObject({ loggedIn: !requiresLogin, active: true });
    expect(db.placeOf(target)).toBeNull();
  };
  try {
    await check();
    gate.reject(new Error('暂时不可用'));
    await db.directoryReady(target);
    expect(db.get(target)?.directoryPlace).toBe('invalid');
    await check();
    await db.directoryReady(target);
    db.setPlace(target, 'vm', vmPlacement.vmId);
    await db.directoriesReady();
    await check();
    db.setPlace(target, 'host');
    await db.directoriesReady();
    expect(db.placeOf(target)).toBe('host');
  } finally { gate.resolve(home); manager?.dispose(); }
});

it.each(['pending', 'invalid', 'conflict', 'vm'])('登记类型不依赖目录：%s', async state => {
  const { db, main } = await subscription('隔离');
  const configs = [{ kind: 'api', authType: 'apiKey' }, { kind: 'kiro', kiroMethod: 'idc' },
    { kind: 'codebuddy', codebuddyAccountId: 'source' }] as const;
  for (const api of configs) {
    const id = api.kind + '01', dir = path.join(isolatedAccountsRoot(api.kind === 'kiro' ? 'kirocli' : 'claude'), id);
    if (state !== 'invalid') fs.mkdirSync(dir, { recursive: true });
    db.write([{ op: 'add', family: key.family, ...(state === 'conflict' ? hostPlacement : vmPlacement), api,
      account: { id, dir, label: '', createdAt: 1 } }]);
  }
  if (state !== 'pending') await db.directoriesReady();
  const rows = main.list().list;
  expect(rows.find(a => a.id === 'api01')?.api).toMatchObject({ authType: 'apiKey', keyHint: '' });
  expect(rows.find(a => a.id === 'kiro01')?.kiro?.method).toBe('idc');
  expect(rows.find(a => a.id === 'codebuddy01')).toMatchObject({ api: { keyHint: '' }, codebuddy: { accountId: 'source' } });
});

it('核验空窗保留登录、绑定和历史，列表、换号、停止建议、运行、采集不碰目录', async () => {
  const { dir, db, main, quota, accounts, usage } = await subscription('隔离');
  const target = { ...key, id: 'pending01' };
  const alias = path.join(process.env.COSYEE_ACCOUNTS_DIR!, target.id);
  fs.mkdirSync(path.dirname(alias), { recursive: true });
  fs.symlinkSync(dir, alias, 'junction');
  const gate = deferred<string>();
  vi.spyOn(fs.promises, 'realpath').mockImplementationOnce(() => gate.promise);
  const calls = syncCalls(file => file.startsWith(alias) || file.startsWith(dir));
  const at = Date.now();
  db.write([{ op: 'add', family: target.family, place: 'host', account: { id: target.id, dir: alias, label: '', createdAt: at } },
    { op: 'observe', key: target, generation: 1, value: { at, login: { status: 'loggedIn' }, quotaBinding: 'previous',
      quota: { kind: 'claude', info: sample(at) } } }, { op: 'active', family: target.family, id: target.id }]);
  db.write([{ op: 'patch', key: target, patch: { label: 'renamed' } }]);
  const check = async () => {
    expect(db.placeOf(target)).toBeNull();
    expect(main.validateTarget(target.id).ok).toBe(false);
    expect(main.isAccountAvailable(target.id)).toBe(false);
    expect(main.subscriptionCandidates()).not.toContain(target.id);
    expect(main.currentUsageGeneration(target.id)).toBeUndefined();
    main.displayName(target.id);
    const rows = main.list().list.filter(a => a.id === target.id);
    expect(rows[0]?.loggedIn).toBe(true);
    expect((await main.listAsync()).list.find(a => a.id === target.id)?.loggedIn).toBe(true);
    expect(suggestSessionAccount('other', 'claude', undefined, rows.map(a => ({ backend: 'claude', id: a.id })),
      () => ({}), k => quota.peek(k))).toBeNull();
    expect(quotaAdviceUntil(accounts.quotaSource(target)!.row.quota)).toBeNull();
    expect((await quota.get(target, { refresh: true })).windows.length).toBeGreaterThan(0);
    expect(await accounts.collectQuota(target, 1, true)).toBe(false);
    expect(usage).toHaveBeenCalledOnce();
    expect(db.get(target)?.observation?.quotaBinding).toBe('previous');
    expect(calls).toEqual([]);
  };
  vi.spyOn(main, 'boundAccount').mockReturnValue(target.id);
  expect(main.sessionAccountState('bound')).toEqual({ id: target.id, missing: false });
  expect(() => main.resolve('bound')).toThrow('会话账号不可用');
  expect(main.validateTarget(target.id)).toMatchObject({ ok: false, error: '正在核验账号目录' });
  expect(main.activeId()).toBe(target.id);
  expect(main.subscriptionCandidates()).toContain(key.id);
  expect(db.get(target)?.directoryPlace).toBe('pending');
  await check();
  gate.resolve(dir);
  await db.directoriesReady();
  expect(db.get(target)).toMatchObject({ label: 'renamed', place: 'host', directoryPlace: 'vm' });
  await check();
});

it.each([false, true])('慢目录不挡本机恢复；删除重加隔离旧回调，换目录：%s', async change => {
  const { dir } = await subscription('隔离');
  const db = new AccountDatabase({ file: ':memory:' });
  cleanup.push(async () => db.close());
  const slow = { ...key, id: 'slow1' }, fast = { ...key, id: 'fast1' };
  const gate = deferred<string>();
  const home = process.env.COSYEE_ACCOUNTS_DIR!;
  const old = path.join(home, slow.id), local = path.join(home, fast.id);
  for (const p of [old, local, old + '-new']) fs.mkdirSync(p, { recursive: true });
  vi.spyOn(fs.promises, 'realpath').mockImplementationOnce(() => gate.promise);
  const add = (id: string, dir: string) => ({ op: 'add' as const, family: key.family, ...hostPlacement, account: { id, dir, label: '', createdAt: 1 } });
  const others = Array.from({ length: 7 }, (_, i) => {
    const id = 'other' + i, dir = path.join(home, id);
    fs.mkdirSync(dir, { recursive: true });
    return add(id, dir);
  });
  db.write([add(slow.id, old), ...others, add(fast.id, local)]);
  await vi.waitFor(() => expect(db.placeOf(fast)).toBe('host'), { timeout: 3000 });
  expect(db.placeOf(slow)).toBeNull();
  expect(db.get(slow)?.directoryPlace).toBe('pending');
  db.write([{ op: 'remove', key: slow, at: 2 }]);
  if (change) {
    // 彻底删除后原编号永久保留，重新登记必须使用新编号。
    db.write([{ op: 'purge', key: slow, generation: 2 }]);
    slow.id = 'newid';
    db.write([add(slow.id, old + '-new')]);
  } else db.write([{ op: 'restore', key: slow }]);
  await db.directoryReady(slow);
  const revision = db.revision;
  gate.resolve(dir);
  await db.directoriesReady();
  expect(db.revision).toBe(revision);
  expect(db.placeOf(slow)).toBe('host');
});

it('核验中重选显式的本机位置，真实归属不能覆盖用户选择', async () => {
  const { dir, db } = await subscription('隔离');
  const target = { ...key, id: 'explicit' };
  const gate = deferred<string>();
  vi.spyOn(fs.promises, 'realpath').mockImplementationOnce(() => gate.promise);
  db.write([{ op: 'add', family: key.family, place: 'host', account: { id: target.id,
    dir: path.join(process.env.COSYEE_ACCOUNTS_DIR!, target.id), label: '', createdAt: 1 } }]);
  expect(db.selectedPlace(target)).toBe('host');
  db.setPlace(target, 'host');
  gate.resolve(dir);
  await db.directoryReady(target);
  expect(db.get(target)).toMatchObject({ place: 'host', directoryPlace: 'vm' });
  expect(db.placeOf(target)).toBeNull();
});

it('隔离采集要求登记身份一致', async () => {
  const { dir, db } = await subscription('隔离');
  const identity = db.get(key)!.identityHash;
  expect(identity).toBeTruthy();
  expect(await isolatedBinding(dir, identity)).toBeTruthy();
  expect(await isolatedBinding(dir, 'different')).toBeUndefined();
});

it('登录中即使列表仍显示登录也不作为停止候选', async () => {
  const { main } = await subscription('本机');
  expect(main.subscriptionCandidates()).toContain(key.id);
  vi.spyOn(main, 'isLoggingIn').mockImplementation(id => id === key.id);
  expect(main.subscriptionCandidates()).not.toContain(key.id);
});

it('八路目录核验释放和续排，超时允许迟到成功', async () => {
  const { dir, db } = fixture();
  const gates = Array.from({ length: 9 }, () => deferred<string>());
  const homes = gates.map((_, i) => path.join(dir, 'slot' + i));
  homes.forEach(home => fs.mkdirSync(home));
  const real = fs.promises.realpath;
  const started: number[] = [];
  vi.spyOn(fs.promises, 'realpath').mockImplementation(async file => {
    const i = homes.indexOf(String(file));
    if (i === -1) return real(file);
    started.push(i);
    return gates[i]!.promise;
  });
  const target = { ...key, id: 'slot0' };
  vi.useFakeTimers();
  try {
    db.write(homes.map((home, i) => ({ op: 'add', family: key.family, place: 'host',
      account: { id: 'slot' + i, dir: home, createdAt: 1, label: '' } })));
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toHaveLength(8);
    await vi.advanceTimersByTimeAsync(5000);
    expect(started).toHaveLength(9);
    expect(db.get(target)?.directoryPlace).toBe('invalid');
  } finally {
    vi.useRealTimers();
    gates.forEach((gate, i) => gate.resolve(homes[i]!));
  }
  await vi.waitFor(() => expect(db.get(target)?.directoryPlace).toBeUndefined());
});

it('目录撤销归还名额，旧任务收尾不删除恢复后的检查，迟到解析最多十六路', async () => {
  const { dir, db } = fixture();
  const target = { ...key, id: 'slot0' };
  const gates = Array.from({ length: 17 }, () => deferred<string>());
  const homes = gates.map((_, i) => path.join(dir, 'slot' + i));
  const started: string[] = [];
  const real = fs.promises.realpath;
  vi.spyOn(fs.promises, 'realpath').mockImplementation(async file => {
    const i = homes.indexOf(String(file));
    if (i < 0) return real(file);
    started.push(String(file));
    return gates[i]!.promise;
  });
  vi.useFakeTimers();
  try {
    const adds = homes.map((home, i) => ({ op: 'add' as const, family: key.family, ...hostPlacement,
      account: { id: 'slot' + i, dir: home, createdAt: 1, label: '' } }));
    db.write([adds[0]!]);
    const old = db.directoryReady(target);
    db.write([{ op: 'remove', key: target, at: 2 }]);
    db.write([{ op: 'restore', key: target }]);
    const current = db.directoryReady(target);
    expect(current).toBeDefined();
    expect(old).toBeDefined();
    const released = vi.fn();
    void old!.then(released);
    await vi.advanceTimersByTimeAsync(0);
    expect(released).toHaveBeenCalledOnce();
    expect(db.directoryReady(target)).toBe(current);
    db.write(adds.slice(1));
    await vi.advanceTimersByTimeAsync(5000);
    expect(started).toEqual(homes.slice(0, 16));
    await vi.advanceTimersByTimeAsync(5000);
    expect(started).toHaveLength(16);
    gates[0]!.reject(new Error('迟到失败'));
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual(homes);
  } finally {
    gates.forEach(gate => gate.resolve(dir));
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
  }
});

it('目录缺失的手动补验从触发起节流三十秒', async () => {
  const { dir, db } = fixture();
  const target = { ...key, id: 'missing' };
  db.write([{ op: 'add', family: key.family, place: 'host', account: { id: target.id, dir: path.join(dir, target.id), createdAt: 1, label: '' } }]);
  await db.directoryReady(target);
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  expect(db.retryDirectory(target)).toBe(true);
  await db.directoryReady(target);
  clock.mockReturnValue(now + 29_999);
  expect(db.retryDirectory(target)).toBe(false);
  clock.mockReturnValue(now + 30_000);
  expect(db.retryDirectory(target)).toBe(true);
  await db.directoryReady(target);
});

it('超时后同编号恢复，旧结果不能放行新任务', async () => {
  const { db, dir } = await subscription('本机');
  const target = { ...key, id: 'again1' }, home = path.join(dir, target.id);
  fs.mkdirSync(home);
  const first = deferred<string>(), second = deferred<string>();
  vi.spyOn(fs.promises, 'realpath').mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
  const add = () => db.write([{ op: 'add', family: key.family, place: 'host', account: { id: target.id, dir: home, createdAt: 1, label: '' } }]);
  vi.useFakeTimers();
  try {
    add();
    await vi.advanceTimersByTimeAsync(5001);
    expect(db.get(target)?.directoryPlace).toBe('invalid');
    db.write([{ op: 'remove', key: target, at: 2 }]);
    db.write([{ op: 'restore', key: target }]);
    first.resolve(home);
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(db.get(target)?.directoryPlace).toBe('pending');
    expect(db.placeOf(target)).toBeNull();
  } finally {
    first.resolve(home); second.resolve(home);
    vi.useRealTimers();
  }
  await db.directoriesReady();
  expect(db.placeOf(target)).toBe('host');
});

it('目录写锁跨首次重试，解锁后自动提交', async () => {
  const { dir } = await subscription('本机');
  const file = path.join(dir, 'locked.sqlite');
  const db = new AccountDatabase({ file, legacy: { raw: {}, sanitized: sanitize({}), groupsFile: null } });
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const lock = new DatabaseSync(file);
  try {
    db.write([{ op: 'add', family: key.family, place: 'host', account: { id: key.id, dir, label: '', createdAt: 1 } }]);
    lock.exec('BEGIN IMMEDIATE');
    vi.useFakeTimers();
    await db.directoriesReady();
    expect(db.get(key)?.directoryPlace).toBe('invalid');
    for (const delay of [250, 500, 1000, 2000, 4000, 8000, 16000, 30000]) {
      const start = Date.now();
      await vi.advanceTimersToNextTimerAsync();
      expect(Date.now() - start).toBe(delay);
      expect(db.get(key)?.directoryPlace).toBe('invalid');
    }
    lock.exec('ROLLBACK');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(db.get(key)?.directoryPlace).toBe('invalid');
    await vi.advanceTimersByTimeAsync(1);
    expect(db.placeOf(key)).toBe('host');
    expect(db.get(key)?.directoryPlace).toBeUndefined();
  } finally { vi.useRealTimers(); lock.close(); db.close(); }
});

it.each([false, true])('别名初验失败重启保留未选与显式位置，目录不代选：%s', async explicit => {
  const { dir } = await subscription('隔离');
  const file = path.join(dir, 'alias.sqlite');
  const alias = path.join(process.env.COSYEE_ACCOUNTS_DIR!, 'alias');
  fs.mkdirSync(path.dirname(alias), { recursive: true });
  fs.symlinkSync(dir, alias, 'junction');
  const first = new AccountDatabase({ file, legacy: { raw: {}, sanitized: sanitize({}), groupsFile: null } });
  vi.spyOn(fs.promises, 'realpath').mockRejectedValueOnce(new Error('暂时不可用'));
  first.write([{ op: 'add', family: key.family, place: explicit ? 'host' : undefined, account: { id: key.id, dir: alias, label: '', createdAt: 1 } }]);
  await first.directoriesReady();
  expect(first.get(key)?.directoryPlace).toBe('invalid');
  first.close();
  const again = new AccountDatabase({ file });
  try {
    await again.directoriesReady();
    expect(again.get(key)?.place).toBe(explicit ? 'host' : undefined);
    expect(again.get(key)?.directoryPlace).toBe('vm');
    expect(again.placeOf(key)).toBeNull();
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const check = new DatabaseSync(file, { readOnly: true });
    try {
      expect(check.prepare('SELECT directory_place FROM accounts WHERE family=? AND id=?').get(key.family, key.id)?.directory_place)
        .toBe('vm');
    } finally { check.close(); }
  } finally { again.close(); }
});

it('补建目录后换号触发恢复，连续校验合并', async () => {
  const { dir, db, main } = await subscription('本机');
  const target = { ...key, id: 'missing' }, home = path.join(dir, 'missing');
  db.write([{ op: 'add', family: key.family, place: 'host', account: { id: target.id, dir: home, label: '', createdAt: 1 } }]);
  await db.directoryReady(target);
  fs.mkdirSync(home);
  expect(main.validateTarget(target.id)).toMatchObject({ error: '正在核验账号目录' });
  const task = db.directoryReady(target);
  expect(task).toBeDefined();
  main.validateTarget(target.id);
  expect(db.directoryReady(target)).toBe(task);
  await task;
  expect(db.get(target)?.directoryPlace).toBeUndefined();
});

it('目录失败拒绝运行，重启补验；关闭后不提交', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-quota-reopen-'));
  cleanup.push(async () => { fs.rmSync(root, { recursive: true, force: true }); });
  const file = path.join(root, 'accounts.db'), dir = path.join(root, 'local');
  const first = new AccountDatabase({ file, legacy: { raw: {}, sanitized: sanitize({}), groupsFile: null } });
  first.write([{ op: 'add', family: key.family, place: 'host', account: { id: key.id, dir, label: '', createdAt: 1 } }]);
  await first.directoriesReady();
  expect(first.get(key)?.directoryPlace).toBe('invalid');
  expect(first.placeOf(key)).toBeNull();
  first.close();
  fs.mkdirSync(dir);
  const gate = deferred<string>();
  const real = vi.spyOn(fs.promises, 'realpath').mockImplementationOnce(() => gate.promise);
  const closed = new AccountDatabase({ file });
  await vi.waitFor(() => expect(real).toHaveBeenCalled());
  const warn = vi.spyOn(console, 'warn');
  closed.close(); gate.resolve(dir);
  await closed.directoriesReady();
  expect(warn).not.toHaveBeenCalled();
  const again = new AccountDatabase({ file });
  await again.directoriesReady();
  expect(again.placeOf(key)).toBe('host');
  again.close();
});

it('隔离绑定未变但完整采样推进也撤销旧证明', async () => {
  const { accounts, db, collect } = await subscription('历史隔离');
  const proof = await accounts.verifyIsolated(key);
  expect(proof).toBeDefined();
  const before = db.get(key)!.observation!;
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000);
  expect(await collect()).toBe(true);
  const after = db.get(key)!.observation!;
  expect(after.quotaBinding).toBe(before.quotaBinding);
  expect(after.quota.fullAt).toBeGreaterThan(before.quota.fullAt!);
  expect(accounts.quotaSource(key)?.verified).toBeUndefined();
});

it('隔离目录受阻即使保有采样绑定也不发起凭据核验', async () => {
  const { db, accounts, dir } = await subscription('历史隔离');
  const target = { ...key, id: 'blocked' }, at = Date.now();
  db.write([{ op: 'add', family: key.family, ...vmPlacement, directoryPlace: 'invalid',
    account: { id: target.id, dir: path.join(dir, target.id), label: '', createdAt: 1 } },
  { op: 'observe', key: target, generation: 1, value: { at, login: { status: 'loggedIn' },
    quotaBinding: db.get(key)!.observation!.quotaBinding, quota: { kind: 'claude', info: sample(at) } } }]);
  expect(accounts.quotaSource(target)).toMatchObject({ isolated: true, blocked: true });
  expect(accounts.verifyIsolated(target, true)).toBeUndefined();
});

it('隔离强制核验立即撤证并阻塞，旧检查结束不能解除新检查的阻塞', async () => {
  const { accounts } = await subscription('历史隔离');
  expect(await accounts.verifyIsolated(key)).toBeDefined();
  const gate = deferred<void>();
  const stat = fs.promises.stat;
  const first = accounts.verifyIsolated(key, true);
  expect(accounts.quotaSource(key)?.verified).toBeUndefined();
  expect(accounts.quotaSource(key)?.blocked).toBe(true);
  vi.spyOn(fs.promises, 'stat').mockImplementationOnce(async (file, opts) => {
    await gate.promise;
    return stat(file, opts);
  });
  const second = accounts.verifyIsolated(key, true);
  try {
    expect(await first).toBeUndefined();
    expect(accounts.verifyIsolated(key)).toBe(second);
    expect(accounts.quotaSource(key)?.blocked).toBe(true);
  } finally { gate.resolve(); await second; }
  expect(accounts.quotaSource(key)?.blocked).toBe(false);
});

it('隔离账号换代后旧对象核验即使凭据未变也不签发证明', async () => {
  const { accounts, db } = await subscription('历史隔离');
  const pending = accounts.verifyIsolated(key, true);
  expect(pending).toBeDefined();
  db.write([{ op: 'invalidate', key }]);
  expect(await pending).toBeUndefined();
  expect(accounts.quotaSource(key)?.verified).toBeUndefined();
});

it('受阻来源即使完整采样仍在推荐期内也不能报告查询成功', async () => {
  const { accounts, service } = fixture();
  expect(service.peek(key).querySucceeded).toBe(true);
  const source = accounts.quotaSource(key)!;
  vi.spyOn(accounts, 'quotaSource').mockReturnValue({ ...source, blocked: true });
  expect(service.peek(key).querySucceeded).toBe(false);
  expect((await service.get(key)).querySucceeded).toBe(false);
});

it('隔离核验在途停荐、合并请求，旧核验不撤销新采样', async () => {
  const { accounts, quota, credential, collect, db } = await subscription('历史隔离');
  const gate = deferred<void>();
  const stat = fs.promises.stat;
  vi.spyOn(fs.promises, 'stat').mockImplementationOnce(async (file, opts) => {
    await gate.promise;
    return stat(file, opts);
  });
  const first = accounts.verifyIsolated(key);
  expect(first).toBeDefined();
  expect(accounts.verifyIsolated(key)).toBe(first);
  expect(quota.peek(key).querySucceeded).toBe(false);
  credential('next');
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000);
  await collect();
  const binding = db.get(key)?.observation?.quotaBinding;
  expect(binding).toBeTruthy();
  expect(await quota.advice([key.id], peek => peek(key).querySucceeded)).toBe(true);
  gate.resolve(); await first;
  expect(db.get(key)?.observation?.quotaBinding).toBe(binding);
  expect(await quota.advice([key.id], peek => peek(key).querySucceeded)).toBe(true);
});

it('登记时识别指向隔离目录的别名，不给本机绑定', async () => {
  const { dir, db, main } = await subscription('历史隔离');
  const alias = path.join(process.env.COSYEE_ACCOUNTS_DIR!, 'alias');
  fs.mkdirSync(path.dirname(alias), { recursive: true });
  fs.symlinkSync(dir, alias, 'junction');
  db.write([{ op: 'add', family: 'claude', ...vmPlacement, account: { id: 'alias', dir: alias, label: '', createdAt: 1 } }]);
  const row = () => db.get({ ...key, id: 'alias' })!;
  await db.directoriesReady();
  expect(row()).toMatchObject(vmPlacement);
  expect(db.placeOf({ ...key, id: 'alias' })).toBe('vm');
  const stat = vi.spyOn(fs, 'statSync');
  const read = vi.spyOn(fs, 'readFileSync');
  const exists = vi.spyOn(fs, 'existsSync');
  const lstat = vi.spyOn(fs, 'lstatSync');
  expect(quotaBinding(row())).toBeUndefined();
  main.list(); main.validateTarget('alias'); main.displayName('alias');
  for (const spy of [stat, read, exists, lstat]) expect(spy.mock.calls.some(([file]) => String(file).startsWith(alias))).toBe(false);
});

it('别名实际归属与明确选择冲突时保留位置，拒绝换号和采集', async () => {
  const { dir, db, main, quota, usage } = await subscription('隔离');
  const alias = path.join(process.env.COSYEE_ACCOUNTS_DIR!, 'conflict');
  fs.mkdirSync(path.dirname(alias), { recursive: true });
  fs.symlinkSync(dir, alias, 'junction');
  const target = { ...key, id: 'conflict' };
  db.write([{ op: 'add', family: target.family, place: 'host', account: { id: target.id, dir: alias, label: '', createdAt: 1 } }]);
  await db.directoriesReady();
  expect(db.get(target)).toMatchObject({ place: 'host', directoryPlace: 'vm' });
  expect(db.selectedPlace(target)).toBe('host');
  expect(db.placeOf(target)).toBeNull();
  expect(main.validateTarget(target.id).ok).toBe(false);
  expect(quotaBinding(db.get(target)!)).toBeUndefined();
  expect((await quota.get(target, { refresh: true })).querySucceeded).toBe(false);
  expect(usage).toHaveBeenCalledOnce();
});

it.each(['建议', '聚合'])('隔离批次等待慢候选期间改写凭据，不补发旧%s', async mode => {
  const { accounts, quota, credential, web } = await subscription('历史隔离');
  const slow = deferred<object | undefined>();
  const verify = accounts.verifyIsolated.bind(accounts);
  const calls = vi.spyOn(accounts, 'verifyIsolated').mockImplementation(k => k.id === 'slow' ? slow.promise : verify(k));
  const update = vi.fn();
  expect(quota.advice([key.id, 'slow'], peek => peek(key).querySucceeded
    ? mode === '建议' ? { account: key.id } : true : null, update)).toBeNull();
  await vi.waitFor(() => expect(accounts.quotaSource(key)?.verified).toBeDefined());
  credential('mid-batch');
  slow.resolve(undefined);
  await vi.waitFor(() => expect(update.mock.calls).toEqual([[null]]));
  expect(calls).toHaveBeenCalledTimes(3);
  expect(web()).toBeNull();
});

it.each([false, true])('多候选仅重验早到的获选账号，五秒内重验超时=%s', async timeout => {
  const { accounts, quota } = await subscription('历史隔离');
  const slow = deferred<object>(), recheck = deferred<object>();
  const verify = accounts.verifyIsolated.bind(accounts);
  const calls = vi.spyOn(accounts, 'verifyIsolated');
  const update = vi.fn();
  const proof = await verify(key);
  calls.mockImplementation((k, fresh) => k.id === 'slow' ? slow.promise : fresh ? recheck.promise : Promise.resolve(proof));
  vi.useFakeTimers();
  quota.advice([key.id, 'slow'], peek => peek(key).querySucceeded ? { account: key.id } : null, update);
  await vi.advanceTimersByTimeAsync(4900);
  slow.resolve({});
  await vi.advanceTimersByTimeAsync(99);
  expect(calls).toHaveBeenLastCalledWith(key, true);
  expect(update).not.toHaveBeenCalled();
  if (timeout) await vi.advanceTimersByTimeAsync(1);
  recheck.resolve(proof!);
  await vi.advanceTimersByTimeAsync(0);
  expect(update.mock.calls).toEqual([[timeout ? null : { account: key.id }]]);
  expect(calls).toHaveBeenCalledTimes(3);
});

async function aggregate(ids: string[]) {
  const { accounts, quota } = await subscription('历史隔离');
  const source = accounts.quotaSource(key, true)!;
  const verified = new Map(ids.map(id => [id, {}]));
  // 原址变更不会主动清除已发出的证明，必须再验才能发现。
  const valid = new Map(verified);
  vi.spyOn(accounts, 'quotaSource').mockImplementation(k => ({ ...source, verified: verified.get(k.id) }));
  const fresh: string[] = [];
  const verify = vi.spyOn(accounts, 'verifyIsolated');
  vi.useFakeTimers();
  const run = (wait: (id: string) => Promise<void> | undefined) => {
    verify.mockImplementation(async (k, force) => {
      if (force) {
        fresh.push(k.id);
        const gate = wait(k.id);
        if (gate) await gate;
      }
      return valid.get(k.id);
    });
    return quota.advice(ids, peek => ids.filter(id => peek({ ...key, id }).querySucceeded));
  };
  return { valid, fresh, run };
}

it('双候选聚合也重验首轮最后完成者，剔除刷新挂起期间失效的账号', async () => {
  const { valid, fresh, run } = await aggregate(['a', 'b']);
  const gate = deferred<void>();
  const pending = run(() => gate.promise);
  await vi.advanceTimersByTimeAsync(1);
  expect(fresh).toEqual(['a', 'b']);
  valid.delete('b');
  gate.resolve();
  expect(await pending).toEqual(['a']);
});

it('双候选聚合慢同伴失证，唯一早到证明在等待期间失效也要剔除', async () => {
  const { valid, fresh, run } = await aggregate(['a', 'b']);
  const gate = deferred<void>();
  const pending = run(id => id === 'b' ? gate.promise : undefined);
  await vi.advanceTimersByTimeAsync(1);
  valid.clear();
  gate.resolve();
  expect(await pending).toEqual([]);
  expect(fresh).toEqual(['a', 'b', 'a']);
});

it('双候选聚合慢同伴失证，两个隔离订阅原址凭据改写后本批即为空', async () => {
  const { db, accounts, quota, credential, dir } = await subscription('历史隔离');
  const second = { ...key, id: 'second' };
  const other = path.join(path.dirname(dir), second.id);
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'second' } }));
  fs.copyFileSync(path.join(dir, '.credentials.json'), path.join(other, '.credentials.json'));
  db.write([{ op: 'add', family: key.family, ...vmPlacement, account: { id: second.id, dir: other, label: '', createdAt: 1 } }]);
  await db.directoriesReady();
  expect(await accounts.collectQuota(second, 1, true)).toBe(false);
  expect(await historicalSample(db, second.id, other)).toBe(true);
  const verify = accounts.verifyIsolated.bind(accounts);
  const gate = deferred<void>(), early = deferred<object | undefined>();
  vi.spyOn(accounts, 'verifyIsolated').mockImplementation(async (k, fresh) => {
    if (fresh && k.id === second.id) await gate.promise;
    const proof = await verify(k, fresh);
    if (fresh && k.id === key.id) early.resolve(proof);
    return proof;
  });
  const query = () => quota.advice([key.id, second.id], peek =>
    [key, second].filter(k => peek(k).querySucceeded).map(k => k.id));
  const pending = query();
  expect(await early.promise).toBeDefined();
  await new Promise<void>(resolve => setImmediate(resolve));
  credential('changed');
  fs.writeFileSync(path.join(other, '.credentials.json'), '{}');
  gate.resolve();
  expect(await pending).toEqual([]);
  expect(await query()).toEqual([]);
});

it('聚合慢同伴耗尽五秒预算，迟到后不再发起收敛刷新', async () => {
  const { fresh, run } = await aggregate(['a', 'b']);
  const gate = deferred<void>();
  const pending = run(id => id === 'b' ? gate.promise : undefined);
  const done = vi.fn();
  void Promise.resolve(pending).then(done);
  await vi.advanceTimersByTimeAsync(5000);
  expect(done.mock.calls).toEqual([[[]]]);
  expect(fresh).toEqual(['a', 'b']);
  gate.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(fresh).toEqual(['a', 'b']);
});

it('三候选聚合剔除先完成刷新、等待慢同伴时失效的账号', async () => {
  const { valid, fresh, run } = await aggregate(['a', 'b', 'c']);
  const gate = deferred<void>();
  const pending = run(id => id === 'b' ? gate.promise : undefined);
  await vi.advanceTimersByTimeAsync(80);
  expect(fresh).toEqual(['a', 'b', 'c']);
  valid.delete('a');
  gate.resolve();
  expect(await pending).toEqual(['b', 'c']);
  expect(fresh.slice(3).sort()).toEqual(['a', 'b', 'c']);
});

it('聚合快速并跑即使微任务层数不同也只强制刷新一轮', async () => {
  const ids = ['a', 'b', 'c'];
  const { fresh, run } = await aggregate(ids);
  expect(await run(id => id === 'b' ? Promise.resolve() : undefined)).toEqual(ids);
  expect(fresh).toEqual(ids);
});

it('聚合收敛刷新共用入口五秒预算，迟到证明不放行', async () => {
  const { fresh, run } = await aggregate(['a', 'b']);
  const slow = deferred<void>(), tail = deferred<void>();
  const done = vi.fn();
  const pending = run(id => fresh.length > 2 ? tail.promise : id === 'b' ? slow.promise : undefined);
  void Promise.resolve(pending).then(done);
  await vi.advanceTimersByTimeAsync(4900);
  slow.resolve();
  await vi.advanceTimersByTimeAsync(99);
  expect(fresh).toHaveLength(4);
  expect(done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(done.mock.calls).toEqual([[[]]]);
  tail.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(done).toHaveBeenCalledTimes(1);
});

it('隔离停止建议立即显示，五秒超时不放行', async () => {
  const { quota } = await subscription('历史隔离');
  const gate = deferred<void>();
  const stat = fs.promises.stat;
  vi.spyOn(fs.promises, 'stat').mockImplementationOnce(async (file, opts) => {
    await gate.promise;
    return stat(file, opts);
  });
  vi.useFakeTimers();
  try {
    const update = vi.fn();
    expect(quota.advice([key.id], peek => peek(key).querySucceeded, update)).toBe(false);
    await vi.advanceTimersByTimeAsync(4999);
    expect(update).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(update).toHaveBeenCalledWith(false);
  } finally { vi.useRealTimers(); gate.resolve(); }
});

it('停止建议逐次复核隔离绑定，同步读取永不沿用旧凭据', async () => {
  const { quota, credential, web } = await subscription('历史隔离');
  const pick = () => quota.advice([key.id], peek => peek(key).querySucceeded);
  expect(quota.peek(key).querySucceeded).toBe(false);
  expect(await pick()).toBe(true);
  credential('changed');
  expect(quota.peek(key).querySucceeded).toBe(false);
  expect(await pick()).toBe(false);
  expect(web()).toBeNull();
});

it('隔离完整采集恢复推荐，凭据续期后复核失效', async () => {
  const { quota, web, credential, collect } = await subscription('历史隔离');
  expect(web()).not.toBeNull();
  credential('renewed');
  await quota.get(key);
  expect(web()).toBeNull();
  await collect();
  expect(web()).not.toBeNull();
});

it('隔离订阅采集中身份变化时不采纳回包', async () => {
  const { db, collect, usage } = await subscription('隔离');
  const before = db.get(key)!.observation!.quota.fullAt!;
  vi.spyOn(Date, 'now').mockReturnValue(before + 1000);
  usage.mockImplementationOnce(async () => {
    db.write([{ op: 'patch', key, patch: { identityHash: 'b'.repeat(64) } },
      { op: 'observe', key, generation: 2, value: { at: before, quota: { kind: 'claude', info: sample(before) } } }]);
    return sample(Date.now());
  });
  await collect();
  expect(usage).toHaveBeenCalledTimes(2);
  expect(db.get(key)!.observation!.quota.fullAt).toBe(before);
});

it('隔离目录核验不探文件，旧本机绑定只展示历史', () => {
  const { db, service, at } = fixture('legacy');
  db.write([{ op: 'observe', key, generation: 1, value: { at: at + 1, quotaBinding: 'old', quota: { kind: 'claude', info: sample(at + 1) } } }]);
  const stat = vi.spyOn(fs, 'statSync').mockImplementation(() => { throw new Error('禁止访问'); });
  const lstat = vi.spyOn(fs, 'lstatSync').mockImplementation(() => { throw new Error('禁止访问'); });
  const read = vi.spyOn(fs, 'readFileSync').mockImplementation(() => { throw new Error('禁止访问'); });
  for (const family of ['claude', 'agy', 'codex', 'codebuddy'] as const) {
    const dir = path.join(isolatedAccountsRoot(family), key.id);
    expect(quotaBinding({ ...key, family, dir })).toBeUndefined();
    expect(quotaBinding({ ...key, family, dir: '//wsl.localhost/synthetic/account' })).toBeUndefined();
  }
  expect(quotaBinding({ ...key, dir: path.join(isolatedAccountsRoot('kirocli'), key.id), api: { kind: 'kiro' } })).toBeUndefined();
  expect(service.peek(key).querySucceeded).toBe(false);
  expect(service.peek(key).windows.length).toBeGreaterThan(0);
  expect(stat).not.toHaveBeenCalled();
  expect(lstat).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it('隔离账号已登记身份但完整采集无法绑定：保留历史、停荐，不连续补采', async () => {
  const { db, service, usage, accounts } = fixture('legacy');
  const collect = vi.spyOn(accounts, 'collectQuota');
  db.write([{ op: 'patch', key, patch: { identityHash: 'a'.repeat(64) } }]);
  const at = Date.now() - 1000;
  db.write([{ op: 'observe', key, generation: 2, value: { at, login: { status: 'loggedIn' }, quota: { kind: 'claude', info: sample(at) } } }]);
  for (let i = 0; i < 10; i++) {
    const result = await service.get(key, { turn: true });
    expect(result.querySucceeded).toBe(false);
    expect(result.windows.length).toBeGreaterThan(0);
  }
  expect(collect).not.toHaveBeenCalled();
  expect(usage).not.toHaveBeenCalled();
});

it('旧库已登记身份但没有采样绑定：仅展示历史，不因当前代次相同而恢复推荐', () => {
  const { db, service, accounts, claude, at } = fixture();
  const current = vi.fn<() => number | undefined>(() => undefined);
  Object.assign(claude, { currentUsageGeneration: current });
  expect(service.peek(key).sampledAt).toBe(at);
  db.write([{ op: 'patch', key, patch: { identityHash: 'a'.repeat(64) } }]);
  db.write([{ op: 'observe', key, generation: 2, value: { at, login: { status: 'loggedIn' }, quota: { kind: 'claude', info: sample(at) } } }]);
  accounts.snapshot();
  expect(current).not.toHaveBeenCalled();
  for (const generation of [2, 3, undefined, 2]) {
    current.mockReturnValue(generation);
    expect(service.peek(key)).toMatchObject({ sampledAt: at, querySucceeded: false });
    expect(service.peek(key).windows.length).toBeGreaterThan(0);
    expect(accounts.quotaSource(key)?.row.quota).toMatchObject({ bindingLost: true });
  }
});

it('完整样本满十五分钟不再推荐，保留历史窗口', () => {
  vi.useFakeTimers();
  const { accounts, at } = fixture();
  const service = new QuotaService(accounts, () => Date.now());
  vi.setSystemTime(at + 899_999);
  expect(service.peek(key).querySucceeded).toBe(true);
  // 固定截止前仍有效的投影，单独验证读取时钟；不能靠投影先过期挡住边界错误。
  const source = accounts.quotaSource(key, true)!;
  expect(quotaAdviceUntil(source.row.quota)).toBe(at + 900_000);
  const boundary = new QuotaService(accounts, () => at + 900_000);
  expect(boundary.peek(key).querySucceeded).toBe(false);
  vi.setSystemTime(at + 900_000);
  expect(service.peek(key)).toMatchObject({ sampledAt: at, querySucceeded: false });
});

it('完整失败与完整成功同刻时停荐，只有更晚的完整成功才能恢复', () => {
  const at = Date.now();
  const sample = { status: 'ok' as const, checkedAt: at + 2, fetchedAt: at + 2, fullFailureAt: at };
  expect(quotaAdviceUntil({ ...sample, fullAt: at })).toBeNull();
  expect(quotaAdviceUntil({ ...sample, fullAt: at + 1 })).toBe(at + 1 + 900_000);
});

it('局部事件保持样本正常也必须按完整采集截止时间停止推荐', () => {
  const { accounts, service, at } = fixture();
  service.noteClaudeEvent(key.id, event, at + 100_000, 1);
  let now = at + 899_999;
  const reader = new QuotaService(accounts, () => now);
  expect(reader.peek(key).querySucceeded).toBe(true);
  now++;
  expect(reader.peek(key).querySucceeded).toBe(false);
});

it('局部成功后仍按完整失败时间退避，满三十秒再采集', async () => {
  const { db, service, accounts } = fixture();
  const failed = Date.now() - 2;
  db.write([{ op: 'observe', key, generation: 1, value: { at: failed, quotaFailed: true } }]);
  service.noteClaudeEvent(key.id, event, failed + 1, 1);
  const collect = vi.spyOn(accounts, 'collectQuota').mockResolvedValue(false);
  let now = failed + 29_999;
  const reader = new QuotaService(accounts, () => now);
  await reader.get(key);
  expect(collect).not.toHaveBeenCalled();
  now++;
  await reader.get(key);
  expect(collect).toHaveBeenCalledTimes(1);
});

it('保留完整采集时间的失败或过期样本没有推荐期限', () => {
  const sample = { checkedAt: 2, fetchedAt: 1, fullAt: 1 };
  for (const status of ['failed', 'expired'] as const) expect(quotaAdviceUntil({ ...sample, status })).toBeNull();
  expect(quotaAdviceUntil({ ...sample, status: 'resetPending' })).toBe(900_001);
});

it('局部更新不续期完整样本', () => {
  vi.useFakeTimers();
  const { service, at } = fixture();
  vi.setSystemTime(at + 900_000);
  service.noteClaudeEvent(key.id, event, at + 899_999, 1);
  expect(service.peek(key)).toMatchObject({ sampledAt: at + 899_999, querySucceeded: false });
});

it('完整成功超时仍可推荐，完整失败后收到局部事件仍不可推荐', () => {
  const { db, service, accounts, at } = fixture();
  expect(service.peek(key)).toMatchObject({ stale: true, querySucceeded: true });
  db.write([{ op: 'observe', key, generation: 1, value: { at: at + 1, quotaFailed: true } }]);
  service.noteClaudeEvent(key.id, event, at + 2, 1);
  expect(service.peek(key)).toMatchObject({ sampledAt: at + 2, querySucceeded: false });
  expect(accounts.quotaSource(key)?.row.quota).toMatchObject({ status: 'ok', fullAt: at, fullFailureAt: at + 1 });
  db.write([{ op: 'observe', key, generation: 1, value: { at: at + 3, quotaBinding: quotaBinding(db.get(key)!), quota: { kind: 'claude', info: sample(at + 3) } } }]);
  expect(accounts.quotaSource(key)?.row.quota).not.toHaveProperty('fullFailureAt');
  expect(service.peek(key).querySucceeded).toBe(true);
});

it.each([-1, 0, 1])('普通读取按完整采样后 60 秒刷新，偏移 %i 毫秒', async offset => {
  vi.useFakeTimers();
  const { service, accounts, at } = fixture();
  const collect = vi.spyOn(accounts, 'collectQuota').mockResolvedValue(true);
  vi.setSystemTime(at + 60_000 + offset);
  expect(await service.get(key)).toMatchObject({ sampledAt: at, stale: offset >= 0 });
  expect(collect).toHaveBeenCalledTimes(offset < 0 ? 0 : 1);
});

it.each([-1, 0, 1])('轮末按完整查询后 180 秒补采，后来的事件不顺延，偏移 %i 毫秒', async offset => {
  vi.useFakeTimers();
  const { service, at, usage } = fixture();
  vi.setSystemTime(at + 180_000 + offset);
  service.noteClaudeEvent(key.id, event, Date.now() - 1, 1);
  expect(service.peek(key).sampledAt).toBe(Date.now() - 1);
  await service.get(key, { turn: true });
  expect(usage).toHaveBeenCalledTimes(offset < 0 ? 0 : 1);
});

it.each([-1, 0, 1])('轮末失败从完成时退避 30 秒，偏移 %i 毫秒', async offset => {
  vi.useFakeTimers();
  const { service, accounts, at } = fixture();
  const pending = deferred<boolean>();
  const collect = vi.spyOn(accounts, 'collectQuota').mockResolvedValue(false).mockReturnValueOnce(pending.promise);
  const first = service.get(key, { turn: true });
  vi.setSystemTime(Date.now() + 5000);
  pending.resolve(false);
  expect(await first).toMatchObject({ stale: true, sampledAt: at });
  vi.setSystemTime(Date.now() + 30_000 + offset);
  await service.get(key, { turn: true });
  expect(collect).toHaveBeenCalledTimes(offset < 0 ? 1 : 2);
});

it('首次普通读取没有旧值时等待采集', async () => {
  vi.useFakeTimers();
  const { service, db, usage } = fixture();
  const fresh = { ...key, id: 'fresh' };
  db.write([{ op: 'add', place: 'host', directoryPlace: 'host', family: fresh.family, account: { id: fresh.id, label: '', dir: path.join(os.tmpdir(), fresh.id), createdAt: 1 } },
    { op: 'observe', key: fresh, generation: 1, value: { at: Date.now() - 1, login: { status: 'loggedIn' } } }]);
  const result = deferred<UsageInfo>();
  usage.mockReturnValue(result.promise);
  const first = service.get(fresh);
  await vi.advanceTimersByTimeAsync(1);
  expect(usage).toHaveBeenCalledOnce();
  const at = Date.now();
  result.resolve(sample(at));
  expect(await first).toMatchObject({ sampledAt: at, stale: true, querySucceeded: false });
});

it.each([0, 60_000])('旧请求失败时返回新代样本，不污染新代退避，样本年龄 %i 毫秒', async age => {
  vi.useFakeTimers();
  const { service, accounts, db } = fixture();
  const result = deferred<boolean>();
  const collect = vi.spyOn(accounts, 'collectQuota').mockReturnValueOnce(result.promise);
  const old = service.get(key, { refresh: true });
  const at = Date.now();
  db.write([{ op: 'invalidate', key }, { op: 'observe', key, generation: 2,
    value: { at, login: { status: 'loggedIn' }, quotaBinding: quotaBinding(db.get(key)!), quota: { kind: 'claude', info: sample(at) } } }]);
  vi.setSystemTime(at + age);
  result.resolve(false);
  expect(await old).toMatchObject({ sampledAt: at, stale: age > 0 });
  await service.get(key);
  expect(collect).toHaveBeenCalledTimes(age ? 2 : 1);
  if (age) expect(collect).toHaveBeenLastCalledWith(key, 2, false);
});

it('旧样本只读和传入已取消的手动请求都不起采集', async () => {
  const { service, accounts, at } = fixture();
  const collect = vi.spyOn(accounts, 'collectQuota');
  const old = service.peek(key);
  expect(old).toMatchObject({ sampledAt: at, stale: true });
  expect(await service.get(key, { refresh: true, signal: AbortSignal.abort() })).toEqual(old);
  expect(collect).not.toHaveBeenCalled();
});

it('停用、Pi 和虚拟机 Kiro 即使手动刷新也不起采集', async () => {
  const { service, accounts, db } = fixture();
  const pi = { family: 'pi', id: 'mockpi' } as const;
  const kiro = { ...key, id: 'kiro' };
  db.write([{ op: 'patch', key, patch: { disabled: true } },
    { op: 'add', place: 'host', directoryPlace: 'host', family: pi.family, account: { id: pi.id, provider: 'mock', authType: 'apiKey', label: '', dir: path.join(os.tmpdir(), pi.id), createdAt: 1 } },
    { op: 'add', ...vmPlacement, directoryPlace: 'vm', family: kiro.family, api: { kind: 'kiro' },
      account: { id: kiro.id, label: '', dir: path.join(isolatedAccountsRoot('kirocli'), kiro.id), createdAt: 1 } }]);
  const collect = vi.spyOn(accounts, 'collectQuota');
  expect((await service.get(key, { refresh: true })).sampledAt).not.toBeNull();
  expect((await service.get(pi, { refresh: true })).unavailableReason).toBe('unsupported');
  expect((await service.get(kiro, { refresh: true })).unavailableReason).toBe('vm_unsupported');
  expect(collect).not.toHaveBeenCalled();
});

it('本地观察为未登录时不发额度查询', async () => {
  const { service, db, usage, claude } = fixture();
  const observe = vi.spyOn(claude, 'observeStatus').mockImplementation(async () => {
    db.write([{ op: 'observe', key, generation: 1, value: { at: Date.now(), login: { status: 'loggedOut' } } }]);
    return true;
  });
  await service.get(key, { refresh: true });
  expect(observe).toHaveBeenCalledOnce();
  expect(usage).not.toHaveBeenCalled();
});

it('接口账号、停用账号和旧代事件不提交观测', () => {
  const { service, accounts, db } = fixture();
  const api = { ...key, id: 'api1' };
  db.write([{ op: 'add', place: 'host', directoryPlace: 'host', family: api.family, api: { kind: 'api' },
    account: { id: api.id, label: '', dir: path.join(os.tmpdir(), api.id), createdAt: 1 } }, { op: 'invalidate', key }]);
  const write = vi.spyOn(accounts, 'noteUsage');
  service.noteClaudeEvent(api.id, event, Date.now(), 1);
  service.noteClaudeEvent(key.id, event, Date.now(), 1);
  db.write([{ op: 'patch', key, patch: { disabled: true } }]);
  service.noteClaudeEvent(key.id, event, Date.now(), accounts.quotaSource(key)!.generation);
  expect(write).not.toHaveBeenCalled();
});

it('最新拒绝事件不能延长普通读取的完整查询时效', async () => {
  const { service, usage } = fixture();
  service.noteClaudeEvent(key.id, event, Date.now() - 50, 1);
  expect((await service.get(key)).stale).toBe(true);
  await vi.waitFor(() => expect(usage).toHaveBeenCalledOnce());
});

it('只收到过限额事件、从没完整查过时算过期，轮末照样查一次', async () => {
  const { service, db, usage } = fixture();
  const fresh = { family: 'claude', id: 'pushed' } as const;
  db.write([{ op: 'add', place: 'host', directoryPlace: 'host', family: 'claude', account: { id: fresh.id, label: '', dir: path.join(os.tmpdir(), fresh.id), createdAt: 1 } }]);
  db.write([{ op: 'observe', key: fresh, generation: 1, value: { at: Date.now() - 10, login: { status: 'loggedIn' },
    partialQuota: true, quota: { kind: 'claude', info: sample(Date.now() - 10) } } }]);
  expect(service.peek(fresh)).toMatchObject({ stale: true, windows: [{ usedPercent: 12 }, {}] });
  await service.get(fresh, { turn: true });
  expect(usage).toHaveBeenCalledOnce();
});

it('虚拟机未执行不推进检查时间，不阻止开机立即轮末采集', async () => {
  const { service, usage, db } = fixture(true);
  const before = db.get(key)!.observation!.quota;
  usage.mockResolvedValueOnce(null);
  await service.get(key, { turn: true });
  expect(db.get(key)!.observation!.quota).toEqual(before);
  expect(service.peek(key).querySucceeded).toBe(false);
  await service.get(key, { turn: true });
  expect(usage).toHaveBeenCalledTimes(2);
});

it('采集返回 false 时即使并发写入新样本也不能清掉退避', async () => {
  const { service, accounts, db } = fixture();
  const collect = vi.spyOn(accounts, 'collectQuota').mockImplementation(async () => {
    const at = Date.now();
    db.write([{ op: 'observe', key, generation: 1, value: { at, quota: { kind: 'claude', info: sample(at) } } }]);
    return false;
  });
  expect((await service.get(key, { refresh: true })).stale).toBe(true);
  expect(service.peek(key).stale).toBe(true);
  await service.get(key);
  expect(collect).toHaveBeenCalledOnce();
});

it.each([true, false])('新模型观测不能当成积分采集，已有旧积分：%s', async credits => {
  const { service, db, at, source } = fixture();
  const buddy = { family: 'codebuddy', id: 'buddy' } as const;
  db.write([{ op: 'add', place: 'host', directoryPlace: 'host', family: buddy.family, account: { id: buddy.id, label: '', dir: path.join(os.tmpdir(), buddy.id), createdAt: 1 } }]);
  const now = Date.now();
  db.write([{ op: 'observe', key: buddy, generation: 1, value: { at: now,
    login: { status: 'loggedIn' },
    ...(credits && { credits: { at, credits: 10, total: 30, used: 20, today: -1, yesterday: 2, planName: 'Pro', groups: [] } }),
    quota: [{ at: now, model: 'm', percent: 20, resetAt: null }] } }]);
  expect(service.peek(buddy)).toMatchObject({ sampledAt: now, stale: true });
  Object.assign(source, { observeLocalLogin: async (_: string, generation: number) => {
    db.write([{ op: 'observe', key: buddy, generation, value: { at: Date.now() + 1, login: { status: 'loggedIn' } } }]);
  } });
  const refresh = vi.spyOn(source, 'refreshSnapshot');
  await service.get(buddy, { turn: true });
  expect(refresh).toHaveBeenCalledOnce();
});

it('周期采集不因新模型观测跳过积分', async () => {
  vi.useFakeTimers();
  const { accounts, scheduler, db, source } = fixture();
  const buddy = { family: 'codebuddy', id: 'buddy' } as const;
  db.write([{ op: 'patch', key, patch: { disabled: true } }]);
  db.write([{ op: 'add', place: 'host', directoryPlace: 'host', family: buddy.family, account: { id: buddy.id, label: '', dir: path.join(os.tmpdir(), buddy.id), createdAt: 1 } }]);
  Object.assign(source, { observeLocalLogin: async (_: string, generation: number) => {
    const at = Date.now();
    db.write([{ op: 'observe', key: buddy, generation, value: { at, login: { status: 'loggedIn' }, quota: [{ at, model: 'm', percent: 20, resetAt: null }] } }]);
  } });
  const refresh = vi.spyOn(source, 'refreshSnapshot');
  accounts.start(); scheduler.start();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(refresh).toHaveBeenCalled();
});

it.each([null, 'https://example.invalid'])('DSH Key 仅官方接口采集钱包：%s', async origin => {
  const { db, service, accounts, source, at } = fixture();
  const dsh = { family: 'dsh', id: 'wallet' } as const;
  db.write([{ op: 'add', place: 'host', directoryPlace: 'host', family: dsh.family, account: { id: dsh.id, label: '', dir: path.join(os.tmpdir(), dsh.id), createdAt: 1 } }]);
  const login = (at: number) => db.write([{ op: 'observe', key: dsh, generation: 1,
    value: { at, authMode: 'apiKey', origin, login: { status: 'loggedIn' } } }]);
  login(at);
  // 已播种的 DSH 不重复写本地登录观测。
  Object.assign(source, { observeLocalLogin: async () => {} });
  const refresh = vi.spyOn(source, 'refreshSnapshot').mockImplementation(async () => {
    const now = Date.now();
    db.write([{ op: 'observe', key: dsh, generation: 1, value: { at: now, quota: { fetchedAt: now, available: true,
      wallets: [{ currency: 'CNY', total: 10, granted: 0, toppedUp: 10 }] } } }]);
    return true;
  });
  const collect = vi.spyOn(accounts, 'collectQuota');
  const result = await service.get(dsh, { refresh: true });
  expect(collect).toHaveBeenCalledTimes(origin ? 0 : 1);
  expect(refresh).toHaveBeenCalledTimes(origin ? 0 : 1);
  if (!origin) expect(result).toMatchObject({ stale: false, windows: [{ amount: 10 }] });
  // 直接进采集层时不经过额度服务入口的自定义接口判断，采集层自己也要挡住。
  refresh.mockClear();
  await accounts.collectQuota(dsh, 1, true);
  expect(refresh).toHaveBeenCalledTimes(origin ? 0 : 1);
});

it('十次刷新共享一次采集与记账，peek 只读内存', async () => {
  const { service, db, usage, record } = fixture();
  const values = await Promise.all(Array.from({ length: 10 }, () => service.get(key, { refresh: true })));
  expect(values.every(v => !v.stale)).toBe(true);
  expect(usage).toHaveBeenCalledTimes(1);
  expect(record).toHaveBeenCalledTimes(1);
  const get = vi.spyOn(db, 'get');
  expect(service.peek(key)).toEqual(values[0]);
  expect(get).not.toHaveBeenCalled();
});

it('甲取消只停止自己等待，乙仍拿到同次采集的新值', async () => {
  const { service, usage, at } = fixture();
  const controller = new AbortController();
  const result = deferred<UsageInfo>();
  usage.mockReturnValue(result.promise);
  const first = service.get(key, { refresh: true, signal: controller.signal });
  const second = service.get(key, { refresh: true });
  controller.abort();
  expect((await first).sampledAt).toBe(at);
  const next = Date.now();
  result.resolve(sample(next));
  expect((await second).sampledAt).toBe(next);
  expect(usage).toHaveBeenCalledOnce();
});

it('请求收到旧值结束后，后台刷新仍落库', async () => {
  const { service, usage, db, at } = fixture();
  const controller = new AbortController();
  const result = deferred<UsageInfo>();
  usage.mockReturnValue(result.promise);
  expect((await service.get(key, { signal: controller.signal })).sampledAt).toBe(at);
  controller.abort();
  const next = Date.now();
  result.resolve(sample(next));
  await vi.waitFor(() => expect(db.get(key)?.observation?.quota.fetchedAt).toBe(next));
});

it.each(['超时', '关闭'])('%s 结束共享等待，迟到结果不写入', async reason => {
  const { service, accounts, usage, db, at } = fixture();
  const timer = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal);
  const started = deferred<void>();
  const result = deferred<UsageInfo>();
  usage.mockImplementation(() => { started.resolve(); return result.promise; });
  const work = service.get(key, { refresh: true });
  await started.promise;
  expect(timeout.mock.calls).toEqual([[30_000]]);
  if (reason === '关闭') accounts.stop();
  else timer.abort();
  expect((await work).stale).toBe(true);
  result.resolve(sample(Date.now()));
  await new Promise(resolve => setImmediate(resolve));
  expect(db.get(key)?.observation?.quota.fetchedAt).toBe(at);
});

it.each([false, true])('普通采集结束才执行手动采集，十个手动请求只追加一次，虚拟机账号：%s', async vm => {
  const { service, usage } = fixture(vm);
  const result = deferred<UsageInfo>();
  usage.mockReturnValueOnce(result.promise);
  await service.get(key);
  const manual = Array.from({ length: 10 }, () => service.get(key, { refresh: true }));
  await vi.waitFor(() => expect(usage).toHaveBeenCalledOnce());
  result.resolve(sample(Date.now() - 100));
  const values = await Promise.all(manual);
  expect(usage.mock.calls.map(call => call[3])).toEqual([false, true]);
  expect(usage).toHaveBeenCalledTimes(2);
  expect(values.every(v => !v.stale)).toBe(true);
});

it('周期与轮末共用一次，手动等待其结束后只追加一次', async () => {
  vi.useFakeTimers();
  const { accounts, scheduler, service, usage } = fixture(true);
  const result = deferred<UsageInfo>();
  usage.mockReturnValueOnce(result.promise);
  accounts.start(); scheduler.start();
  await vi.advanceTimersByTimeAsync(5000);
  const turn = service.get(key, { turn: true });
  const pending = [accounts.refresh(key), service.get(key, { refresh: true }), service.get(key, { refresh: true })];
  await vi.waitFor(() => expect(usage.mock.calls.map(call => call[3])).toEqual([false]));
  const at = Date.now();
  vi.setSystemTime(at + 1);
  result.resolve(sample(at));
  expect((await turn).sampledAt).toBe(at);
  expect(await Promise.all(pending)).toMatchObject([true, { sampledAt: at + 1 }, { sampledAt: at + 1 }]);
  expect(usage.mock.calls.map(call => call[3])).toEqual([false, true]);
});

it.each(['invalidate', 'remove', 'login'] as const)('%s 后的旧结果不能写入', async op => {
  const { service, db, usage, record, claude, at } = fixture();
  const started = deferred<void>();
  const result = deferred<UsageInfo>();
  usage.mockImplementation(() => { started.resolve(); return result.promise; });
  const work = service.get(key, { refresh: true });
  await started.promise;
  if (op === 'login') claude.isLoggingIn.mockReturnValue(true);
  else db.write([op === 'remove' ? { op, key, at: Date.now() } : { op, key }]);
  result.resolve(sample(Date.now())); await work;
  expect(db.get(key)?.observation?.quota.fetchedAt ?? at).toBe(at);
  expect(record).not.toHaveBeenCalled();
});

it('事件保留 shares 和 scoped，不推进完整采集时钟，旧代与同刻不覆盖', async () => {
  const { service, usage, at, db } = fixture();
  const time = Date.now() - 500;
  service.noteClaudeEvent(key.id, event, time, 2);
  expect(service.peek(key).sampledAt).toBe(at);
  service.noteClaudeEvent(key.id, event, time, 1);
  expect(service.peek(key).windows).toMatchObject([{ usedPercent: 42, severity: 'critical', rejected: true, shares: [{ percent: 5 }] }, { label: 'M' }]);
  const revision = db.snapshot().revision;
  for (const t of [time, time - 1]) service.noteClaudeEvent(key.id, event, t, 1);
  expect(db.snapshot().revision).toBe(revision);
  expect(db.get(key)?.observation?.quota.fullAt).toBe(at);
  await service.get(key, { turn: true });
  await service.get(key, { turn: true });
  expect(usage).toHaveBeenCalledTimes(1);
});

it('失败保留旧值，普通读退避，手动刷新强制取', async () => {
  const { service, usage, at } = fixture();
  usage.mockResolvedValue(null);
  expect(await service.get(key, { refresh: true })).toMatchObject({ stale: true, sampledAt: at });
  await service.get(key);
  expect(usage).toHaveBeenCalledTimes(1);
  await service.get(key, { refresh: true });
  expect(usage).toHaveBeenCalledTimes(2);
});

it.each([{}, { refresh: true }, { turn: true }])('未运行的虚拟机不启动、不查询 %j', async options => {
  const { service, usage, at } = fixture(true);
  const start = vi.fn();
  const bridge: VmQuotaBridge = { namespaceOf: () => 'ns', egressInfo: () => ({ mode: 'proxy', state: 'ok' }),
    vmRunning: vi.fn(async () => false), quota: vi.fn(async () => { start(); return null; }) };
  usage.mockImplementation((id, _, signal, manual) => fetchIsolatedClaudeQuota(bridge, id, !!manual, signal));
  expect(await service.get(key, options)).toMatchObject({ stale: true, sampledAt: at });
  await vi.waitFor(() => expect(bridge.vmRunning).toHaveBeenCalledOnce());
  expect(bridge.quota).not.toHaveBeenCalled(); expect(start).not.toHaveBeenCalled();
});

it.each(['status', 'abort', 'late'] as const)('桥接总超时、取消与迟到拒绝：%s', async phase => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const running = deferred<boolean>();
  const late = deferred<null>();
  const quota = vi.fn((_ref: unknown, _signal: AbortSignal) => late.promise);
  const bridge: VmQuotaBridge = { namespaceOf: () => 'ns', egressInfo: () => ({ mode: 'proxy', state: 'ok' }),
    vmRunning: () => running.promise, quota };
  const work = fetchVmQuota(bridge, 'agy', key.id, true, controller.signal, 50);
  await vi.advanceTimersByTimeAsync(40);
  if (phase !== 'status') running.resolve(true);
  await vi.advanceTimersByTimeAsync(1);
  if (phase === 'abort') controller.abort();
  else await vi.advanceTimersByTimeAsync(9);
  await expect(work).resolves.toBeNull();
  if (phase === 'status') {
    running.resolve(true); await Promise.resolve(); expect(quota).not.toHaveBeenCalled();
  } else {
    expect(quota.mock.calls[0][1].aborted).toBe(true);
    late.reject(new Error('late'));
  }
  expect(vi.getTimerCount()).toBe(0);
});

it('100 账号投影，五组各取 20 次平均', () => {
  const { db } = fixture();
  const state = db.snapshot();
  const row = state.accounts.find(a => a.id === key.id)!;
  state.accounts = Array.from({ length: 100 }, (_, i) => ({ ...row, id: `sub${i}`, position: i + 1 }));
  const project = () => new AccountSnapshotIndex(state).snapshot();
  expect(project().rows).toHaveLength(100);
  for (let i = 0; i < 20; i++) project();
  const times = Array.from({ length: 5 }, () => {
    const start = performance.now();
    for (let i = 0; i < 20; i++) project();
    return (performance.now() - start) / 20;
  });
  console.log('projection ms', times.join(', '));
});
