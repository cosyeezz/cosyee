// 额度面板账号显示：存储清洗与读写、各 family 列表条目的 showInQuota。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setActiveConfigDir } from './paths.js';
import { sanitize, sanitizeQuotaPanelAccounts, StateStore } from './workspaces.js';

let tmp: string;
let base: string;
let root: string;
const stores: StateStore[] = [];

async function openStore() {
  const store = new StateStore(path.join(tmp, 'state.json'));
  stores.push(store);
  await store.load();
  return store;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-quota-panel-'));
  base = path.join(tmp, 'claude');
  root = path.join(tmp, 'accounts');
  fs.mkdirSync(base, { recursive: true });
  for (const key of ['HOME', 'USERPROFILE', 'COSYEE_HOME', 'COSYEE_SUBAGENT_ACCOUNTS_DIR']) vi.stubEnv(key, path.join(tmp, key));
  vi.stubEnv('CLAUDE_CONFIG_DIR', base);
  vi.stubEnv('COSYEE_ACCOUNTS_DIR', root);
  setActiveConfigDir(null);
});

afterEach(async () => {
  for (const store of stores.splice(0)) {
    try { await store.idle(); } finally { store.closeAccounts(); }
  }
  setActiveConfigDir(null);
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

describe('存储：quotaPanelAccounts', () => {
  it('sanitize 非数组为 undefined，丢弃非法元素并去重', () => {
    expect(sanitizeQuotaPanelAccounts(undefined)).toBeUndefined();
    expect(sanitizeQuotaPanelAccounts('claude:a')).toBeUndefined();
    expect(sanitizeQuotaPanelAccounts({})).toBeUndefined();
    expect(sanitizeQuotaPanelAccounts(['claude:default', 'claude:default', 'bogus:x', 'codex', 'codex:', 3, null, 'pi:pppp1111'])).toEqual([
      'claude:default',
      'pi:pppp1111',
    ]);
    expect(sanitize({ quotaPanelAccounts: ['claude:default', 'nope:1', 5] }).quotaPanelAccounts).toEqual(['claude:default']);
    expect(sanitize({ quotaPanelAccounts: 'x' }).quotaPanelAccounts).toBeUndefined();
  });

  it('未设置全部显示；首次设置按 allKeys 初始化；落盘后可重载', async () => {
    const store = await openStore();
    store.accountDb.write([
      { op: 'add', family: 'codex', account: { id: 'abcd1234', label: '', dir: path.join(tmp, 'abcd1234'), createdAt: 1 } },
      { op: 'add', family: 'pi', account: { id: 'pppp1111', label: '', dir: path.join(tmp, 'pppp1111'), createdAt: 2, provider: 'test', authType: 'oauth' } },
    ]);
    expect(store.isShownInQuota('codex', 'abcd1234')).toBe(true);
    expect(store.setShownInQuota('codex', 'abcd1234', false, ['codex:abcd1234', 'pi:pppp1111'])).toBe(true);
    expect(store.accountDb.snapshot().quotaPanelAccounts).toEqual(['pi:pppp1111']);
    expect(store.isShownInQuota('pi', 'pppp1111')).toBe(true);
    expect(store.isShownInQuota('codex', 'abcd1234')).toBe(false);
    expect(store.isShownInQuota('pi', 'new00001')).toBe(false);
    expect(store.setShownInQuota('codex', 'abcd1234', false, [])).toBe(false);
    expect(store.setShownInQuota('codex', 'abcd1234', true, [])).toBe(true);
    await store.idle();
    store.closeAccounts();
    const reloaded = await openStore();
    expect(reloaded.accountDb.snapshot().quotaPanelAccounts).toEqual(['pi:pppp1111', 'codex:abcd1234'].sort());
  });
});
