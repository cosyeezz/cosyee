import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  const options = { offline: false, timeout: false, lostReceipt: false };
  const request = async (req: AccountRequest, opts: { start: boolean }) => {
    expect(opts.start).toBe(false);
    if (options.offline) return { ok: false, error: 'vm_not_running' };
    if (req.op === 'begin') {
      expect(req.relogin).toBe(generation > 0);
      state = 'ready';
    }
    if (req.op === 'rollback') state = 'rolled_back';
    if (req.op === 'purge') state = 'purged';
    if (req.op === 'commit') {
      if (options.timeout) return { ok: false, error: 'timeout' };
      generation++;
      state = 'committed';
      if (options.lostReceipt) return { ok: false, error: 'disconnected' };
    }
    return { ok: true, result: { state, generation, txGeneration: generation } };
  };
  const open = () => new GuestStore(db, vm, request as GuestRequest);
  return { store: open(), open, options, state: () => state };
}

it('uses only txId on login and refuses host fallback, legacy references and project mounts', async () => {
  const { store } = fixture();
  const tx = await store.begin(key.id, key.family);
  const login = guestClaudeSite(tx.source, false);
  expect(Object.keys(login.guestAccount!)).toEqual(['txId']);
  expect(login.mounts).toEqual([]);
  const dirFor = vi.fn(() => { throw Error('host path'); });
  const accounts = { dirFor, guestAccount: () => ({ api: true, disabled: false, source: db.get(key)?.guest }) };
  const sites = new AccountSites({ accounts, platform: 'linux' } as never);
  await expect(sites.site(key.id, 'sandbox')).rejects.toThrow('重新登录');
  await tx.commit({ label: 'synthetic', api: { kind: 'api' } });
  await expect(sites.site(key.id, 'host')).rejects.toThrow('不可用');
  const site = await sites.site(key.id, 'sandbox');
  expect(site.guestAccount).toEqual({ engine: 'claude', accountId: key.id });
  expect(site.mounts).toEqual([]);
  expect(site.env.COSYEE_GUEST_API).toBe('1');
  expect(site.env.ANTHROPIC_API_KEY).toBeUndefined();
  expect(sites.projectMounts(key.id, { hostCwd: '/work', guestCwd: '/work' })).toEqual([]);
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
  await expect(tx.commit({ label: 'test', api })).rejects.toThrow('power loss');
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
