import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Accounts } from './index.js';
import { hasExecutionSource } from './record-kind.js';
import { configuredClaudeAccount } from '../engine/host/defaultInventory.js';
import { ledgerAccountKind } from '../engine/host/ledgerAccountKind.js';
import type { AccountRequest } from '../vm/accountProtocol.js';
import { emptyFields } from './account-migration.js';
import { AccountDatabase } from './database.js';
import { GuestStore, type GuestRequest } from './guestStore.js';
import { AccountSites, guestClaudeSite } from '../engine/adapters/claude/accounts.js';

const key = { family: 'claude', id: 'abc123' } as const;
const data = { label: 'synthetic', identityHash: 'a'.repeat(64) };
const vm = 'vm-a';
let db: AccountDatabase;
afterEach(() => { db.close(); vi.restoreAllMocks(); });
function fixture(file = ':memory:') {
  db = new AccountDatabase({ file, legacy: { raw: {}, sanitized: emptyFields(), groupsFile: null } });
  let generation = 0, state = 'unknown';
  const options = { offline: false, timeout: false, lostReceipt: false, noInspect: false, busy: false };
  const clear = vi.fn(async () => {});
  const request = async (req: AccountRequest, opts: { start: boolean }) => {
    expect(opts.start).toBe(false);
    if (options.offline || req.op === 'inspect' && options.noInspect) return { ok: false, error: 'vm_not_running' };
    if (req.op === 'inspect' && req.accountId !== key.id) return { ok: true, result: { state: 'ready', generation: 0, txGeneration: 0 } };
    if (req.op === 'begin') {
      expect(req.relogin).toBe(req.accountId === key.id && generation > 0);
      state = 'ready';
    }
    if (req.op === 'rollback') state = 'rolled_back';
    if (req.op === 'purge') state = 'purged';
    if (req.op === 'commit') {
      if (options.busy) return { ok: false, error: 'busy' };
      if (options.timeout) return { ok: false, error: 'timeout' };
      generation++;
      state = 'committed';
      if (options.lostReceipt) return { ok: false, error: 'disconnected' };
    }
    return { ok: true, result: { state, generation, txGeneration: generation } };
  };
  const open = (id = vm) => new GuestStore(db, id, request as GuestRequest, clear);
  return { store: open(), open, options, clear, state: () => state };
}

it('执行账号检查引用、账号族与仓库，拒绝空来源及错配', async () => {
  const { store } = fixture();
  await (await store.begin(key.id, key.family)).commit(data);
  const row = db.get(key)!;
  expect(hasExecutionSource(row)).toBe(true);
  expect(hasExecutionSource({ ...row, guest: undefined })).toBe(false);
  expect(hasExecutionSource({ ...row, guest: undefined, dir: 'old-vm' })).toBe(false);
  expect(hasExecutionSource({ ...row, guest: undefined, place: 'host' })).toBe(false);
  const codebuddy = { ...row, family: 'codebuddy' as const, api: undefined, guest: { ...row.guest!, engine: 'codebuddy' as const } };
  expect(hasExecutionSource(codebuddy)).toBe(true);
  expect(hasExecutionSource({ ...codebuddy, guest: undefined, dir: 'old-vm' })).toBe(false);
  expect(hasExecutionSource({ ...codebuddy, guest: undefined, id: 'default' })).toBe(false);
  expect(hasExecutionSource({ ...codebuddy, guest: undefined, place: 'host', dir: 'local' })).toBe(true);
  // 仓库名是 kiro，不是运行名 kirocli。
  const kiro = { ...row, api: { kind: 'kiro' } as const, guest: { ...row.guest! } };
  Object.assign(kiro.guest, { engine: 'kiro' });
  expect(hasExecutionSource(kiro)).toBe(true);
  expect(hasExecutionSource({ ...row, id: 'other' })).toBe(false);
  expect(hasExecutionSource({ ...row, family: 'codex' })).toBe(false);
  expect(hasExecutionSource({ ...row, vmId: 'other' })).toBe(false);
  expect(hasExecutionSource({ ...row, api: { kind: 'kiro' } })).toBe(false);
});

it.each([true, false])('客体清单和账本按来源判断，不读宿主个人目录，API=%s', async api => {
  const { store } = fixture();
  await (await store.begin(key.id, key.family)).commit(api ? { label: 'test', api: { kind: 'api' } } : data);
  const claude = { disabled: () => false, guestAccount: () => ({ source: db.get(key)?.guest, api }),
    dirFor: () => { throw Error('host path'); }, isApi: () => false, isKiro: () => false };
  expect(configuredClaudeAccount(key.id, claude)).toEqual({ id: key.id });
  expect(ledgerAccountKind('claude', key.id, { claude, known: () => true })).toBe(api ? 'api' : 'subscription');
});

it('重启保留客体委派默认，模型菜单沿用已有标签映射', async () => {
  const { store } = fixture();
  const models = { alias: { sonnet: { id: 'guest-model' } } };
  await (await store.begin(key.id, key.family)).commit({ label: 'test', api: { kind: 'api', tag: 'test', models } });
  db.write([{ op: 'delegate', group: 'api', id: key.id }]);
  const accounts = new Accounts({ store: { accountDb: db, state: db.legacyFields(), isAccountDisabled: () => false } as never,
    running: () => 0, stop: async () => {}, onChanged: () => {} });
  accounts.init();
  expect(db.legacyFields().delegateDefaultAccounts.api).toBe(key.id);
  expect(accounts.has(key.id)).toBe(true);
  expect(accounts.currentUsageGeneration(key.id)).toBe(db.get(key)?.generation);
  expect(accounts.guestModels(key.id)).toMatchObject(models);
  db.write([{ op: 'groupModels', tag: 'test', models: { fallback: 'shared-model' } }]);
  expect(accounts.guestModels(key.id)).toMatchObject({ fallback: 'shared-model' });
});

it('uses only txId on login and refuses host fallback, legacy references and credential mounts', async () => {
  const { store } = fixture();
  const tx = await store.begin(key.id, key.family);
  const login = guestClaudeSite(tx.source, false);
  expect(Object.keys(login.guestAccount!)).toEqual(['txId']);
  expect(login.mounts).toEqual([]);
  const dirFor = vi.fn(() => { throw Error('host path'); });
  const accounts = { dirFor, guestAccount: () => ({ api: true, disabled: false, source: db.get(key)?.guest }) };
  const sites = new AccountSites({ accounts, baseHome: tmpdir(), platform: 'linux' } as never);
  await expect(sites.site(key.id, 'sandbox')).rejects.toThrow('重新登录');
  await expect(sites.login(key.id)).rejects.toThrow('重新登录');
  await tx.commit({ label: 'synthetic', api: { kind: 'api' } });
  await expect(sites.site(key.id, 'host')).rejects.toThrow('不可用');
  const site = await sites.site(key.id, 'sandbox');
  expect(site.guestAccount).toEqual({ engine: 'claude', accountId: key.id });
  expect(site.mounts).toEqual([]);
  expect(site.env.COSYEE_GUEST_API).toBe('1');
  expect(site.env.ANTHROPIC_API_KEY).toBeUndefined();
  expect(site.env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(site.home);
  expect(site.env.CLAUDE_CONFIG_DIR).not.toBe(site.home);
  expect(sites.projectMounts(key.id, { hostCwd: '/work', guestCwd: '/mnt/work' })).toEqual([{
    host: join(tmpdir(), 'projects', '-work'), guest: site.env.CLAUDE_CONFIG_DIR + '/projects/-mnt-work', mode: 'rw', create: true,
  }]);
  expect(dirFor).not.toHaveBeenCalled();
});

it('publishes a reference and replaces only its generation on relogin', async () => {
  const { store } = fixture();
  for (const generation of [1, 2]) {
    await (await store.begin(key.id, key.family)).commit(data);
    expect(db.get(key)).toMatchObject({ dir: null, guest: { engine: 'claude', accountId: key.id, vmId: vm, generation }, ...data });
    expect(db.placeOf(key)).toBe('vm');
    expect(db.legacyFields().accounts.list).toEqual([]);
  }
});
it('rolls back cancellation and an interrupted ready transaction', async () => {
  const f = fixture();
  await (await f.store.begin(key.id, key.family)).rollback();
  expect(f.state()).toBe('rolled_back');
  await f.store.begin(key.id, key.family);
  await f.open().recover();
  expect(f.state()).toBe('rolled_back');
  expect(db.guestIntents(vm)).toEqual([]);
});
it('does not publish prepared metadata on timeout before guest commit', async () => {
  const f = fixture();
  f.options.timeout = true;
  await expect((await f.store.begin(key.id, key.family)).commit(data)).rejects.toThrow();
  expect(f.state()).toBe('rolled_back');
  expect(db.get(key)).toBeUndefined();
});
it.each([true, false])('未确认提交保留身份，恢复只解除未发布账号的线路，已提交=%s', async committed => {
  const f = fixture();
  Object.assign(f.options, { noInspect: true, timeout: !committed, lostReceipt: committed });
  const a = await f.store.begin(key.id, key.family);
  const b = await f.open('vm-b').begin('second', key.family);
  const first = a.commit(data);
  await Promise.all([expect(first).rejects.toThrow('未确认'), expect(b.commit(data)).rejects.toThrow('vm-a')]);
  await expect(b.commit(data)).rejects.toThrow('自动核对');
  f.options.noInspect = false;
  await f.open().recover();
  expect(f.clear).toHaveBeenCalledTimes(committed ? 0 : 1);
  expect(!!db.get(key)).toBe(committed);
  if (committed) await expect(b.commit(data)).rejects.toMatchObject({ code: 'ACCOUNT_ALREADY_AUTHORIZED' });
  await b.rollback();
});

it('删除替换未结算重登，迟到发布不能复活，删机只清本机意图', async () => {
  const f = fixture();
  await (await f.store.begin(key.id, key.family)).commit(data);
  const tx = await f.store.begin(key.id, key.family);
  const pending = tx.commit(data);
  db.write([{ op: 'remove', key, at: 100 }]);
  await expect(pending).rejects.toThrow();
  // 提交失败后自动补做清理，不留到下次登录。
  await vi.waitFor(() => expect(db.guestIntents(vm)).toEqual([]));
  expect(f.state()).toBe('purged');
  expect(db.get(key)?.removedAt).toBe(100);
  await f.open('vm-b').begin('other', key.family);
  await f.store.begin('newaccount', key.family);
  db.forgetGuestVm(vm);
  db.forgetGuestVm(vm);
  expect(db.pendingGuestVms()).toEqual(['vm-b']);
});

it('没有客体引用的旧 VM 行删除时也替换登录意图，离线后可续删', async () => {
  const f = fixture();
  db.write([{ op: 'add', family: 'claude', place: 'vm', vmId: vm,
    account: { id: key.id, label: 'legacy', dir: join(tmpdir(), 'cosyee-legacy'), createdAt: 1 } }]);
  const tx = await f.store.begin(key.id, 'claude');
  f.options.offline = true;
  await expect(tx.commit(data)).rejects.toThrow('未确认');
  db.write([{ op: 'remove', key, at: 2 }]);
  expect(db.guestIntents(vm)).toMatchObject([{ operation: 'purge' }]);
  expect(db.pendingIdentity('claude', data.identityHash)).toBeFalsy();
  f.options.offline = false;
  await f.open().recover();
  expect(f.state()).toBe('purged');
  expect(db.guestIntents(vm)).toEqual([]);
});

it('同族的 Claude、Kiro 和 API 不互相占用授权身份', async () => {
  const f = fixture();
  await (await f.store.begin(key.id, 'claude')).commit(data);
  const kiro = await f.store.begin('kiro001', 'kiro');
  const api = await f.store.begin('api001', 'claude');
  f.options.offline = true;
  await expect(kiro.commit({ ...data, api: { kind: 'kiro', kiroMethod: 'github' } })).rejects.toThrow('未确认');
  await expect(api.commit({ ...data, api: { kind: 'api' } })).rejects.toThrow('未确认');
  expect(db.pendingIdentity('kiro', data.identityHash)).toContain(vm);
  expect(db.pendingIdentity('claude', data.identityHash)).toBeFalsy();
});

it('写入线路后、准备元数据前中断，恢复会解除线路；一个账号清理失败不挡住其他账号', async () => {
  const f = fixture();
  // 两个意图由上一个进程留下，都没有元数据。
  for (const accountId of ['badclear', 'goodtx']) db.reserveGuest({ engine: key.family, vmId: vm, accountId, txId: `tx${accountId}`, operation: 'login' });
  f.clear.mockImplementation(async (...a: unknown[]) => { if ((a[0] as { accountId: string }).accountId === 'badclear') throw new Error('网络配置不可读'); });
  await expect(f.store.recover()).rejects.toThrow('网络配置不可读');
  expect(db.guestIntents(vm)).toMatchObject([{ accountId: 'badclear' }]);
  f.clear.mockImplementation(async () => {});
  await f.store.recover();
  expect(db.guestIntents(vm)).toEqual([]);
  expect(f.clear).toHaveBeenCalledTimes(3);
});

it('换到虚拟机的登录未结算时删除来源账号，新账号一并清理并释放授权身份', async () => {
  const f = fixture();
  const origin = { family: 'claude' as const, id: 'origin' };
  db.write([{ op: 'add', family: 'claude', directoryPlace: 'host', account: { id: origin.id, label: '', dir: join(tmpdir(), 'cosyee-origin'), createdAt: 1 } }]);
  const tx = await f.store.begin(key.id, 'claude');
  Object.assign(f.options, { lostReceipt: true, noInspect: true });
  await expect(tx.commit({ ...data, origin: { id: origin.id, generation: db.get(origin)!.generation } })).rejects.toThrow('未确认');
  db.write([{ op: 'remove', key: origin, at: 2 }]);
  expect(db.pendingIdentity('claude', data.identityHash)).toBeFalsy();
  await f.store.recover();
  expect(f.state()).toBe('purged');
  expect(f.clear).toHaveBeenCalledTimes(1);
  expect(db.guestIntents(vm)).toEqual([]);
  expect(db.get(key)).toBeUndefined();
});

it('核对其他账号期间删除来源账号，新产生的清理在同一轮完成', async () => {
  const f = fixture();
  const origin = { family: 'claude' as const, id: 'origin' };
  db.write([{ op: 'add', family: 'claude', directoryPlace: 'host', account: { id: origin.id, label: '', dir: join(tmpdir(), 'cosyee-origin'), createdAt: 1 } }]);
  const tx = await f.store.begin(key.id, 'claude');
  Object.assign(f.options, { lostReceipt: true, noInspect: true });
  await expect(tx.commit({ ...data, origin: { id: origin.id, generation: db.get(origin)!.generation } })).rejects.toThrow('未确认');
  db.reserveGuest({ engine: key.family, vmId: vm, accountId: 'slowtx', txId: 'txslowtx', operation: 'login' });
  Object.assign(f.options, { lostReceipt: false, noInspect: false });
  const target = db.guestIntents(vm).find(i => i.accountId === key.id)!;
  vi.spyOn(db, 'guestIntents').mockReturnValueOnce(db.guestIntents(vm).filter(i => i.txId !== target.txId));
  f.clear.mockImplementationOnce(async () => {
    db.write([{ op: 'remove', key: origin, at: 2 }]);
    void f.store.recover();
  });
  await f.store.recover();
  expect(db.guestIntents(vm)).toEqual([]);
  expect(f.state()).toBe('purged');
  expect(db.get(key)).toBeUndefined();
});

it('提交明确失败时由调用方回滚线路，不重复解除', async () => {
  const f = fixture();
  const tx = await f.store.begin(key.id, 'claude');
  Object.assign(f.options, { busy: true });
  await expect(tx.commit(data)).rejects.not.toThrow('未确认');
  expect(f.state()).toBe('rolled_back');
  expect(f.clear).not.toHaveBeenCalled();
  expect(db.guestIntents(vm)).toEqual([]);
});

it('虚拟机一直运行时，下一次登录先补核对未确认的提交', async () => {
  const f = fixture();
  Object.assign(f.options, { lostReceipt: true, noInspect: true });
  await expect((await f.store.begin(key.id, key.family)).commit(data)).rejects.toThrow('未确认');
  expect(db.get(key)).toBeUndefined();
  Object.assign(f.options, { lostReceipt: false, noInspect: false });
  // 没有任何启动事件，重登同一账号也不会被旧意图挡住。
  const next = await f.store.begin(key.id, key.family);
  expect(db.get(key)?.guest?.generation).toBe(1);
  expect(db.guestIntents(vm)).toHaveLength(1);
  await next.rollback();
});

it('reconciles a lost commit response by txId', async () => {
  const f = fixture();
  f.options.lostReceipt = true;
  await (await f.store.begin(key.id, key.family)).commit(data);
  expect(db.get(key)?.guest?.generation).toBe(1);
});
it('reopens after a failed host write; never serializes the put body or extra fields', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cosyee-guest-store-'));
  const file = join(root, 'accounts.sqlite');
  const f = fixture(file);
  const logs: unknown[][] = [];
  for (const method of ['warn', 'log', 'error', 'info'] as const) vi.spyOn(console, method).mockImplementation((...values) => { logs.push(values); });
  const apiKey = 'SYNTHETIC_KEY_42387';
  const tx = await f.store.begin(key.id, key.family);
  const api = { kind: 'api' as const, apiKey };
  await tx.put('cosyee-api.json', Buffer.from(JSON.stringify(api)));
  vi.spyOn(db, 'write').mockImplementationOnce(() => { throw new Error('power loss'); });
  await expect(tx.commit({ label: 'test', api })).rejects.toThrow('未确认');
  const expectedMigrationId = db.migrationId;
  db.close();
  db = new AccountDatabase({ file, expectedMigrationId });
  await f.open().recover();
  await f.open().recover();
  expect(db.get(key)?.guest?.generation).toBe(1);
  expect(db.guestIntents(vm)).toEqual([]);
  expect(JSON.stringify(logs)).not.toContain(apiKey);
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) expect(readFileSync(join(entry.parentPath, entry.name)).includes(apiKey)).toBe(false);
  }
});
it('recovers Codex independently of a Claude transaction with the same id', async () => {
  const f = fixture();
  const other = { family: 'codex', id: key.id } as const;
  const claude = await f.store.begin(key.id, key.family);
  const codex = await f.store.begin(other.id, other.family);
  expect(db.guestIntents(vm).map(i => i.engine).sort()).toEqual(['claude', 'codex']);
  await claude.rollback();
  f.options.lostReceipt = true;
  await codex.commit(data);
  expect(db.get(key)).toBeUndefined();
  expect(db.get(other)?.guest?.engine).toBe('codex');
  db.write([{ op: 'remove', key: other, at: 100 }]);
  f.options.offline = true;
  await expect(f.open().recover()).rejects.toThrow('虚拟机未运行');
  expect(db.guestIntents(vm)).toMatchObject([{ engine: 'codex', operation: 'purge' }]);
  f.options.offline = false;
  await f.open().recover();
  expect(db.guestIntents(vm)).toEqual([]);
});

it('queues purge atomically and does not start a stopped VM', async () => {
  const f = fixture();
  await (await f.store.begin(key.id, key.family)).commit(data);
  db.write([{ op: 'remove', key, at: 100 }]);
  f.options.offline = true;
  await expect(f.store.recover()).rejects.toThrow('虚拟机未运行');
  expect(db.pendingGuestVms()).toEqual([vm]);
  f.options.offline = false;
  await f.store.recover();
  expect(f.state()).toBe('purged');
  expect(db.pendingGuestVms()).toEqual([]);
});
