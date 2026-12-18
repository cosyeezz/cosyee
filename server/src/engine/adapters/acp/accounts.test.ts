import { expect, it, vi } from 'vitest';
import type { DriverProcess, GuestInstall } from '../../contract.js';
import type { AdapterOptions, Account } from './adapter.js';
import { createDshAdapter } from '../dsh/index.js';
import { createPiAdapter } from '../pi/index.js';
import { createKiroCliAdapter } from '../kirocli/index.js';

const install: GuestInstall = { kind: 'npm', package: 'fixture', bin: 'fixture', version: '1' };

it('ACP 账号投影补齐 groupLabel、icon、locked，并保留 Kiro loginId 与 kiroId', async () => {
  const accounts: Account[] = [
    { id: 'k1', label: 'K1', home: '/tmp/k1', state: 'ready', isDefault: true, group: 'custom',
      groupLabel: '自定义组', icon: 'custom-icon', locked: '共用登录态', loginId: 'kiro:k1', kiroId: 'group-1' },
    { id: 'k2', label: 'K2', home: '/tmp/k2', state: 'auth-required' },
  ];
  const base: AdapterOptions = { machine: 'local', accounts: async () => accounts, install: async () => install };
  const kiro = createKiroCliAdapter({
    ...base,
    instances: { forAccount: async () => { throw new Error('unexpected'); } },
  });
  const list = await kiro.accounts();
  expect(list[0]).toMatchObject({
    ref: { machine: 'local', type: 'kirocli', accountId: 'k1' },
    label: 'K1', group: 'custom', groupLabel: '自定义组', icon: 'custom-icon', locked: '共用登录态',
    loginId: 'kiro:k1', kiroId: 'group-1', state: 'ready', isDefault: true,
  });
  expect(list[1]).toMatchObject({
    label: 'K2', groupLabel: 'Kiro CLI', icon: 'kiro', loginId: 'kiro:k2', kiroId: 'k2', state: 'auth-required',
  });
  expect(list[1].locked).toBeUndefined();
  expect('locked' in list[1]).toBe(false);
});

it('Pi 账号投影使用引擎显示名/图标并脱敏邮箱标签，且过滤未实现的 login 能力', async () => {
  const accounts: Account[] = [
    { id: 'p1', label: 'me@example.invalid', home: '/tmp/p1', state: 'ready', group: 'anthropic' },
  ];
  const pi = createPiAdapter({
    machine: 'local', accounts: async () => accounts, install: async () => install,
    quota: async () => null,
  });
  expect((await pi.accounts())[0]).toMatchObject({
    label: 'Pi', group: 'anthropic', groupLabel: 'Pi', icon: 'pi', state: 'ready',
  });
  expect(pi.capabilities.some(c => c.id === 'login')).toBe(false);
  expect(pi.login).toBeUndefined();
});

it('dsh 账号投影分组显示名与旧菜单一致为 DeepSeek', async () => {
  const accounts: Account[] = [
    { id: 'd1', label: 'D1', home: '/tmp/d1', state: 'ready', group: 'account' },
  ];
  const dsh = createDshAdapter({ machine: 'local', accounts: async () => accounts, install: async () => install });
  expect((await dsh.accounts())[0]).toMatchObject({ group: 'account', groupLabel: 'DeepSeek', icon: 'dsh' });
});

it('ACP 适配器仅在注入 login 实现时声明并暴露 login 能力', async () => {
  const proc = { pid: 1 } as unknown as DriverProcess;
  const login = vi.fn(async () => proc);
  const base: AdapterOptions = { machine: 'local', accounts: async () => [], install: async () => install };
  const withLogin = createDshAdapter({ ...base, login });
  expect(withLogin.capabilities.some(c => c.id === 'login')).toBe(true);
  expect(withLogin.login).toBeTypeOf('function');
  expect(await withLogin.login!('d1', { mode: 'custom' })).toBe(proc);
  expect(login).toHaveBeenCalledWith('d1', { mode: 'custom' });
  const withoutLogin = createDshAdapter(base);
  expect(withoutLogin.capabilities.some(c => c.id === 'login')).toBe(false);
  expect(withoutLogin.login).toBeUndefined();
});
