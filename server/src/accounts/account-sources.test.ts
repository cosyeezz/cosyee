import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { Scheduler } from '../scheduler/engine.js';
import { AccountDatabase } from './database.js';
import { AccountService } from './account-service.js';
import { AccountSnapshotIndex } from './account-snapshot.js';
import type { AccountRecord } from './database.js';
import { cleanupRequirement } from './sources/claude.js';

it('旧库占位与允许隐藏的本机账号不同', () => {
  const db = new AccountDatabase({ file: ':memory:' });
  try {
    expect(db.snapshot().accounts.filter(a => a.id === 'default').map(a => a.family).sort()).toEqual(['agy', 'claude', 'codex']);
    for (const family of ['claude', 'codex'] as const) {
      db.write([{ op: 'hideLocal', family, identity: 'synthetic' }]);
      expect(db.get({ family, id: 'default' })?.hiddenIdentity).toBe('synthetic');
    }
    // 故意模拟越过 TypeScript 的无效请求。
    expect(() => db.write([{ op: 'hideLocal', family: 'agy' as 'claude', identity: 'synthetic' }])).toThrow();
  } finally { db.close(); }
});

it.each([false, true])('Pi 只刷新本地身份，注入登录读取能力：%s', async enabled => {
  const db = new AccountDatabase({ file: ':memory:' });
  const scheduler = new Scheduler();
  const key = { family: 'pi', id: 'synthetic' } as const;
  const observeLocalLogin = vi.fn(async () => {
    db.write([{ op: 'observe', key, generation: 1, value: { at: 10, login: { status: 'loggedIn' } } }]);
  });
  const source = { isLoggingIn: () => false, supportsSnapshotRefresh: () => true, refreshSnapshot: vi.fn(async () => true) };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-synthetic-'));
  let service: AccountService | undefined;
  try {
    db.write([{ op: 'add', family: key.family, place: 'host', account: { id: key.id, label: '', createdAt: 1,
      dir, provider: 'mock', authType: 'oauth' } }]);
    await db.directoriesReady();
    service = new AccountService({ db, scheduler, running: () => 0, occupied: () => false, broadcast: () => {},
      families: () => new AccountSnapshotIndex(db.snapshot()).snapshot().families,
      sources: { claude: { isLoggingIn: () => false, currentUsageGeneration: () => undefined, observeStatus: async () => false },
        agy: source, codex: source, pi: { ...source, ...(enabled && { observeLocalLogin }) }, codebuddy: source, dsh: source },
      usage: async () => null, balance: async () => null, record: () => {}, cleanupKiro: async () => 'retry' });
    await expect(service.collectQuota(key, 1, true)).resolves.toBe(enabled);
    expect(observeLocalLogin).toHaveBeenCalledTimes(enabled ? 1 : 0);
    expect(source.refreshSnapshot).not.toHaveBeenCalled();
  } finally {
    service?.stop();
    await scheduler.shutdown();
    db.close();
    fs.rmdirSync(dir);
  }
});

it.each([
  ['claude', { kind: 'kiro' }, 'owned'],
  ['claude', { kind: 'codebuddy', codebuddyAccountId: 'source' }, 'localOnly'],
  ['claude', { kind: 'codebuddy' }, 'reject'],
  ['claude', { kind: 'api' }, 'ordinary'],
  ['codebuddy', undefined, 'localOnly'],
  ['codebuddy', { kind: 'api' }, 'reject'],
  // 绑定只属于 Claude 族；出现在其他族说明记录异常，不能当成已确认归属。
  ['agy', { kind: 'kiro' }, 'reject'],
  ['codex', { kind: 'codebuddy', codebuddyAccountId: 'source' }, 'reject'],
  ['dsh', undefined, 'ordinary'],
] as const)('%s 绑定 %o 的清除要求为 %s', (family, api, expected) => {
  expect(cleanupRequirement({ family, id: 'synthetic', api } as AccountRecord)).toBe(expected);
});
