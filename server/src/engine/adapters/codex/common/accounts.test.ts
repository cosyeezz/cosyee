import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createAgyAdapter } from '../../agy/index.js';
import { createCodexAdapter } from '../index.js';

let base: string;
let dirA: string;
let dirB: string;
beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'codex-accounts-'));
  dirA = path.join(base, 'a');
  dirB = path.join(base, 'b');
  await mkdir(dirA);
  await mkdir(dirB);
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

it('Codex 账号投影补齐分组显示名、图标、锁定原因并保留凭据文件状态判断', async () => {
  await writeFile(path.join(dirA, 'auth.json'), '{}');
  const entries = [
    { id: 'a', label: 'A', loggedIn: true, active: true, authMode: 'chatgpt', plan: 'Pro',
      groupLabel: 'Codex 组', icon: 'codex', locked: '固定出口' },
    { id: 'b', label: 'B', loggedIn: true, active: false, authMode: 'apiKey' },
  ];
  const adapter = createCodexAdapter({
    machine: 'local',
    accounts: {
      list: () => ({ list: entries }),
      accountFor: id => ({ dir: id === 'a' ? dirA : id === 'b' ? dirB : null }),
    },
    cli: { command: 'fake-codex' },
  });
  const got = await adapter.accounts();
  expect(got[0]).toMatchObject({
    ref: { machine: 'local', type: 'codex', accountId: 'a' }, label: 'A',
    group: 'chatgpt', groupLabel: 'Codex 组', icon: 'codex', locked: '固定出口', state: 'ready', isDefault: true,
  });
  // 账号源说已登录但凭据文件不在：仍以磁盘检查为准确认 auth-required（双数据源风险保留项）。
  expect(got[1]).toMatchObject({ group: 'apiKey', groupLabel: 'API Key', icon: 'codex', state: 'auth-required' });
  expect(got[1].locked).toBeUndefined();
  expect('locked' in got[1]).toBe(false);
});

it('Agy 账号投影补齐 groupLabel/icon/locked，并仍检查令牌文件', async () => {
  await writeFile(path.join(dirA, 'antigravity-oauth-token'), '{}');
  const entries = [
    { id: 'a', label: 'A', loggedIn: true, active: true },
    { id: 'b', label: 'B', loggedIn: true, active: false, locked: '仅限直连', groupLabel: '自选组', icon: 'custom' },
  ];
  const adapter = createAgyAdapter({
    machine: 'local',
    accounts: {
      list: () => ({ list: entries }),
      accountFor: id => ({ dir: id === 'a' ? dirA : id === 'b' ? dirB : null }),
    },
    cli: { command: 'fake-agy' },
  });
  const got = await adapter.accounts();
  expect(got[0]).toMatchObject({
    ref: { machine: 'local', type: 'agy', accountId: 'a' }, groupLabel: 'Antigravity', icon: 'agy',
    state: 'ready', isDefault: true,
  });
  expect(got[1]).toMatchObject({
    groupLabel: '自选组', icon: 'custom', locked: '仅限直连', state: 'auth-required',
  });
  expect(got[0].locked).toBeUndefined();
});
