import { expect, it, vi } from 'vitest';
import { createAgyAdapter } from '../../agy/index.js';
import { createCodexAdapter } from '../index.js';

it('Codex 账号只投影旧源 loggedIn 三态、统一 Codex 分组名并触发旧源探测', async () => {
  const entries = [
    { id: 'a', label: 'A', loggedIn: true, active: true, authMode: 'chatgpt', plan: 'Pro',
      groupLabel: 'Codex 组', icon: 'codex', locked: '固定出口' },
    { id: 'b', label: 'B', loggedIn: true, active: false, authMode: 'apiKey' },
    { id: 'c', label: 'C', loggedIn: false, active: false, authMode: 'deviceAuth' },
    { id: 'd', label: 'D', loggedIn: null, active: false, authMode: 'chatgpt' },
    { id: 'e', label: 'E', loggedIn: null, active: false, disabled: true },
  ];
  const list = vi.fn((_o?: { probe?: boolean }) => ({ list: entries }));
  const accountFor = vi.fn(() => null);
  const adapter = createCodexAdapter({
    machine: 'local',
    accounts: { list, accountFor },
    cli: { command: 'fake-codex' },
  });
  const got = await adapter.accounts();
  expect(list).toHaveBeenCalledWith({ probe: true });
  expect(accountFor).not.toHaveBeenCalled();
  expect(got[0]).toMatchObject({
    ref: { machine: 'local', type: 'codex', accountId: 'a' }, label: 'A',
    group: 'chatgpt', groupLabel: 'Codex 组', icon: 'codex', locked: '固定出口', state: 'ready', isDefault: true,
  });
  expect(got[1]).toMatchObject({ group: 'apiKey', groupLabel: 'Codex', icon: 'codex', state: 'ready' });
  expect(got[1].locked).toBeUndefined();
  expect('locked' in got[1]).toBe(false);
  expect(got[2]).toMatchObject({ group: 'deviceAuth', groupLabel: 'Codex', state: 'auth-required' });
  expect(got[3]).toMatchObject({ group: 'chatgpt', groupLabel: 'Codex', state: 'unknown' });
  expect(got[4]).toMatchObject({ groupLabel: 'Codex', state: 'disabled' });
});

it('Agy 账号只投影旧源 loggedIn、补齐字段并触发旧源探测', async () => {
  const entries = [
    { id: 'a', label: 'A', loggedIn: true, active: true },
    { id: 'b', label: 'B', loggedIn: true, active: false, locked: '仅限直连', groupLabel: '自选组', icon: 'custom' },
    { id: 'c', label: 'C', loggedIn: false, active: false },
    { id: 'd', label: 'D', loggedIn: null, active: false },
  ];
  const list = vi.fn((_o?: { probe?: boolean }) => ({ list: entries }));
  const accountFor = vi.fn(() => null);
  const adapter = createAgyAdapter({
    machine: 'local',
    accounts: { list, accountFor },
    cli: { command: 'fake-agy' },
  });
  const got = await adapter.accounts();
  expect(list).toHaveBeenCalledWith({ probe: true });
  expect(accountFor).not.toHaveBeenCalled();
  expect(got[0]).toMatchObject({
    ref: { machine: 'local', type: 'agy', accountId: 'a' }, groupLabel: 'Antigravity', icon: 'agy',
    state: 'ready', isDefault: true,
  });
  expect(got[1]).toMatchObject({
    groupLabel: '自选组', icon: 'custom', locked: '仅限直连', state: 'ready',
  });
  expect(got[0].locked).toBeUndefined();
  expect(got[2]).toMatchObject({ groupLabel: 'Antigravity', state: 'auth-required' });
  expect(got[3]).toMatchObject({ groupLabel: 'Antigravity', state: 'unknown' });
});
