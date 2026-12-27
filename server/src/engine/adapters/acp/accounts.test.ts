import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { DriverProcess, GuestInstall } from '../../contract.js';
import type { AdapterOptions, Account } from './adapter.js';
import { createDshAdapter } from '../dsh/index.js';
import { createPiAdapter } from '../pi/index.js';
import { createKiroCliAdapter } from '../kirocli/index.js';
import { createKiroAdapter } from '../../../accounts/adapters/kiro.js';
import { spawnVmLogin } from '../../../accounts/loginSandbox.js';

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

it('虚拟机里的 Kiro 账号只能放进沙箱，没登录时也能取到登录位置，不查宿主凭据', async () => {
  const forAccount = vi.fn(async () => { throw new Error('unexpected'); });
  const home = path.resolve('/tmp/kiro-vm');
  const kiro = createKiroCliAdapter({
    machine: 'local', install: async () => install, instances: { forAccount },
    accounts: async () => [
      { id: 'vm1', label: '', home, state: 'auth-required', vm: true },
      { id: 'host1', label: '', home, state: 'ready' },
      { id: 'host2', label: '', home, state: 'auth-required' },
    ],
  });
  const site = await kiro.site('vm1', 'sandbox');
  expect(site).toMatchObject({
    auth: 'cli',
    env: { KIRO_HOME: site.home, KIRO_TEST_DB_PATH: site.home + '/data.sqlite3', KIRO_RUNTIME_DIR: '/cli/runtime' },
  });
  for (const [id, where] of [['vm1', 'host'], ['host1', 'sandbox'], ['host2', 'sandbox']] as const) {
    await expect(kiro.site(id, where)).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
  }
  const hostSite = await kiro.site('host1', 'host');
  expect(hostSite.auth).toBeUndefined();
  expect(hostSite.env?.KIRO_RUNTIME_DIR).toBeUndefined();
  const ref = { machine: 'local', type: 'kirocli', accountId: 'vm1' } as const;
  for (const op of ['kiro.apiKey', 'kiro.accessToken']) {
    await expect(kiro.hostCall!(op, {}, ref)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  }
  expect(forAccount).not.toHaveBeenCalled();

  const proc = {} as DriverProcess;
  const spawn = vi.fn(async () => proc);
  const signal = new AbortController().signal;
  const execution = createKiroAdapter({} as never).vmLogin('builderId')!;
  const start = (mode: 'vm' | 'local') =>
    spawnVmLogin({ resolve: () => ({ mode }), spawn } as never, ref, execution, site, ['whoami'], signal);
  await expect(start('local')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(spawn).not.toHaveBeenCalled();
  expect(await start('vm')).toBe(proc);
  expect(spawn).toHaveBeenCalledWith(ref, '/cli/bin/kiro-cli', ['whoami'],
    { signal, env: expect.objectContaining({ KIRO_HOME: site.home }) });
});
