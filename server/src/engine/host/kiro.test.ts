import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AccountRef, KiroBalance } from '@cosyee/shared';
import { KirocliAccountSource } from '../../accounts/kirocli-env.js';
import type { KiroEndpoint } from '../contract.js';
import { fault } from '../contract.js';
import { createKiroHost, kiroQuotaWindows, type KiroAccountSource } from './kiro.js';

let base: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'engine-host-kiro-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(base, { recursive: true, force: true });
});

async function writeAccountConfig(dir: string, kiro: Record<string, unknown>) {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'cosyee-api.json'), JSON.stringify({ apiKey: 'fixture', authType: 'apiKey', kiro }));
}

function makeHarness() {
  type Check = { usable: boolean | null; reason: string | null };
  const clock = { now: 1_700_000_000_000 };
  const checks = new Map<string, Check>([
    ['a', { usable: true, reason: null }],
    ['b', { usable: null, reason: null }],
    ['nocred', { usable: false, reason: 'kiro.rs 里没有这个账号的凭据' }],
    ['disabled', { usable: false, reason: '凭据已被 kiro.rs 停用' }],
    ['legacy', { usable: false, reason: '旧版独立端口账号：重新登录后才能用于 Kiro CLI' }],
  ]);
  const refs = new Map<string, { id: string; dir: string; label?: string }>([
    ['a', { id: 'a', dir: path.join(base, 'kirocli', 'a'), label: 'A' }],
    ['b', { id: 'b', dir: path.join(base, 'kirocli', 'b'), label: 'B' }],
    ['nocred', { id: 'nocred', dir: path.join(base, 'kirocli', 'nocred'), label: 'NoCred' }],
    ['disabled', { id: 'disabled', dir: path.join(base, 'kirocli', 'disabled'), label: 'Disabled' }],
  ]);
  const list = [
    { id: 'a', dir: path.join(base, 'a'), label: 'A' },
    { id: 'b', dir: path.join(base, 'b'), label: 'B' },
    { id: 'nocred', dir: path.join(base, 'nocred'), label: 'NoCred' },
    { id: 'disabled', dir: path.join(base, 'disabled'), label: 'Disabled' },
    { id: 'legacy', dir: path.join(base, 'legacy'), label: 'Legacy' },
  ];
  const endpoints = new Map<string, KiroEndpoint>([
    ['a', { namespaceId: null, baseUrl: 'http://127.0.0.1:5001', group: 'a', credentialId: 7 }],
    ['b', { namespaceId: null, baseUrl: 'http://127.0.0.1:5002', group: 'b', credentialId: 7 }],
  ]);
  const resolve = vi.fn(async (account: AccountRef) => {
    const ep = endpoints.get(account.accountId);
    if (!ep) throw fault('ACCOUNT_UNAVAILABLE', 'Kiro 凭据或分组异常，已暂停使用');
    return ep;
  });
  const apiKey = vi.fn((id: string): string | null => id === 'a' ? 'ksk_fixture_secret_value' : null);
  const accessToken = vi.fn(async () => ({
    accessToken: 'fixture-access-token-secret',
    expiresAt: new Date(clock.now + 600_000).toISOString(),
    authMethod: 'social' as const,
    provider: 'Google',
  }));
  const tokens = { apiKey, accessToken };
  const service = {
    balance: vi.fn(async (_accountId: string): Promise<KiroBalance> => ({
      subscription: 'Pro', used: 25, limit: 100, resetsAt: clock.now + 3_600_000,
    })),
    cachedBalance: vi.fn((_accountId: string): KiroBalance | null => null),
  };
  const credentialIds = new Map<string, number | null>([['a', 7], ['b', 7], ['nocred', 7], ['disabled', 7]]);
  const active = { id: 'a' };
  const accountSource: KiroAccountSource = {
    check: vi.fn((id: string) => checks.get(id) ?? { usable: false, reason: 'Kiro 账号不存在' }),
    accountFor: vi.fn((id: string) => refs.get(id) ?? null),
    activeAccount: vi.fn(() => refs.get(active.id) ?? null),
  };
  const host = createKiroHost({
    listKiroAccounts: () => list,
    accountSource,
    pool: { resolve },
    tokens,
    service,
    credentialIdOf: id => credentialIds.get(id) ?? null,
    now: () => clock.now,
  });
  return { host, resolve, tokens, service, accountSource, endpoints, checks, refs, active, credentialIds, clock, list };
}

const refA: AccountRef = { machine: 'local', type: 'kirocli', accountId: 'a' };

it('每次按当前位置解析 Kiro 端点与 credentialId，迁移后重新解析到新地址', async () => {
  const h = makeHarness();
  const access = await h.host.instances.forAccount(refA);
  expect(access.url).toBe('http://127.0.0.1:5001');
  expect(access.credentialId).toBe(7);
  expect(h.resolve).toHaveBeenCalledWith(refA);

  h.endpoints.set('a', { namespaceId: 'ns-1', baseUrl: 'http://127.0.0.1:6002', group: 'a', credentialId: 7 });
  const moved = await h.host.instances.forAccount(refA);
  expect(moved).not.toBe(access);
  expect(moved.url).toBe('http://127.0.0.1:6002');
  expect(moved.credentialId).toBe(7);
  expect(h.resolve).toHaveBeenCalledTimes(2);

  h.endpoints.set('a', { namespaceId: 'ns-1', baseUrl: 'http://127.0.0.1:7003', group: 'a', credentialId: 9 });
  h.credentialIds.set('a', 9);
  const relogged = await h.host.instances.forAccount(refA);
  expect(relogged.url).toBe('http://127.0.0.1:7003');
  expect(relogged.credentialId).toBe(9);
  expect(h.resolve).toHaveBeenCalledTimes(3);
});

it('apiKey 与 accessToken 按需调用旧 KiroTokenSource，且不在可序列化结构或日志里保存密钥', async () => {
  const h = makeHarness();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const access = await h.host.instances.forAccount(refA);
  expect(Object.keys(access).sort()).toEqual(['accessToken', 'apiKey', 'credentialId', 'quota', 'url']);
  expect(JSON.stringify(access)).toBe(JSON.stringify({
    url: 'http://127.0.0.1:5001', credentialId: 7,
  }));
  expect(JSON.stringify(access)).not.toContain('fixture');
  expect(h.tokens.apiKey).not.toHaveBeenCalled();
  expect(h.tokens.accessToken).not.toHaveBeenCalled();

  expect(await access.apiKey()).toBe('ksk_fixture_secret_value');
  expect(await access.apiKey()).toBe('ksk_fixture_secret_value');
  expect(h.tokens.apiKey).toHaveBeenCalledTimes(2);
  expect(h.tokens.apiKey).toHaveBeenCalledWith('a');
  expect(h.tokens.accessToken).not.toHaveBeenCalled();

  const first = await access.accessToken({ refreshBelowMs: 300_000 });
  const second = await access.accessToken({ refreshBelowMs: 300_000 });
  expect(first.accessToken).toBe('fixture-access-token-secret');
  expect(second).toEqual(first);
  expect(h.tokens.accessToken).toHaveBeenCalledTimes(2);
  expect(h.tokens.accessToken).toHaveBeenCalledWith('a');
  expect(JSON.stringify(access)).not.toContain('fixture');
  expect(warn).not.toHaveBeenCalled();
  expect(log).not.toHaveBeenCalled();
});

it('解析出的 credentialId 与账号当前配置不一致或配置缺失时拒绝取密钥/令牌/余额', async () => {
  const h = makeHarness();
  const access = await h.host.instances.forAccount(refA);
  h.credentialIds.set('a', 8);
  await expect(access.apiKey()).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
  await expect(access.accessToken({ refreshBelowMs: 300_000 })).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
  await expect(access.quota()).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
  expect(h.tokens.apiKey).not.toHaveBeenCalled();
  expect(h.tokens.accessToken).not.toHaveBeenCalled();
  expect(h.service.cachedBalance).not.toHaveBeenCalled();
  expect(h.service.balance).not.toHaveBeenCalled();

  h.credentialIds.delete('a');
  await expect(access.apiKey()).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
});

it('账号不存在、凭据缺失和实例解析失败返回正确的 EngineFault', async () => {
  const h = makeHarness();
  await expect(h.host.instances.forAccount({ ...refA, accountId: 'missing' }))
    .rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });
  expect(h.resolve).not.toHaveBeenCalled();

  const legacy = await h.host.instances.forAccount({ ...refA, accountId: 'legacy' }).catch(e => e);
  expect(legacy).toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
  expect(String(legacy.message)).toContain('旧版独立端口账号');
  await expect(h.host.instances.forAccount({ ...refA, accountId: 'nocred' }))
    .rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE', message: 'kiro.rs 里没有这个账号的凭据' });
  await expect(h.host.instances.forAccount({ ...refA, accountId: 'disabled' }))
    .rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE', message: '凭据已被 kiro.rs 停用' });
  expect(h.resolve).not.toHaveBeenCalled();

  h.resolve.mockRejectedValueOnce(fault('CONFLICT', 'Kiro 实例正在交接，请重新获取地址'));
  await expect(h.host.instances.forAccount(refA))
    .rejects.toMatchObject({ code: 'CONFLICT', message: 'Kiro 实例正在交接，请重新获取地址' });

  h.resolve.mockRejectedValueOnce(new Error('secret detail ksk_fixture_secret_value'));
  const failed = await h.host.instances.forAccount(refA).catch(e => e);
  expect(failed).toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  expect(String(failed.message)).not.toContain('secret');

  h.endpoints.set('a', { namespaceId: null, baseUrl: '', group: 'a', credentialId: 7 });
  await expect(h.host.instances.forAccount(refA)).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
});

it('令牌/密钥/余额接口出错时转换为固定文案的 EngineFault，不泄露底层错误内容', async () => {
  const h = makeHarness();
  const access = await h.host.instances.forAccount(refA);
  h.tokens.accessToken.mockRejectedValueOnce(new Error('token failure ksk_fixture_secret_value'));
  const tokenErr = await access.accessToken({ refreshBelowMs: 300_000 }).catch(e => e);
  expect(tokenErr).toMatchObject({ code: 'AUTH_REQUIRED' });
  expect(String(tokenErr.message)).not.toContain('secret');
  expect(JSON.stringify(tokenErr)).not.toContain('secret');

  h.tokens.apiKey.mockImplementationOnce(() => { throw new Error('key failure ksk_fixture_secret_value'); });
  const keyErr = await access.apiKey().catch(e => e);
  expect(keyErr).toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
  expect(String(keyErr.message)).not.toContain('secret');

  h.service.balance.mockRejectedValueOnce(new Error('balance failure ksk_fixture_secret_value'));
  const balErr = await access.quota().catch(e => e);
  expect(balErr).toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
  expect(String(balErr.message)).not.toContain('secret');
});

it('quota 复用旧余额接口及缓存并换算成本月窗口；无额度或已重置返回 null', async () => {
  const h = makeHarness();
  const access = await h.host.instances.forAccount(refA);
  const cached: KiroBalance = { subscription: 'Pro', used: 25, limit: 100, resetsAt: h.clock.now + 60_000 };
  h.service.cachedBalance.mockReturnValueOnce(cached);
  expect(await access.quota()).toEqual([{
    id: 'monthly', label: '本月', usedPercent: 25, resetsAt: cached.resetsAt,
  }]);
  expect(h.service.balance).not.toHaveBeenCalled();

  h.service.balance.mockResolvedValueOnce({ subscription: 'Pro', used: 80, limit: 100, resetsAt: null });
  expect(await access.quota()).toEqual([{ id: 'monthly', label: '本月', usedPercent: 80 }]);
  expect(h.service.balance).toHaveBeenCalledWith('a');
  expect(h.service.cachedBalance).toHaveBeenCalledWith('a');

  expect(kiroQuotaWindows({ subscription: null, used: 5, limit: 10, resetsAt: h.clock.now - 1 }, h.clock.now)).toBeNull();
  expect(kiroQuotaWindows({ subscription: null, used: 0, limit: 0, resetsAt: null }, h.clock.now)).toBeNull();
  expect(kiroQuotaWindows(null, h.clock.now)).toBeNull();
});

it.each(['limit', 'used', 'resetsAt'] as const)('quota 对 %s 的非有限值丢弃窗口', field => {
  const now = 1_700_000_000_000;
  const valid = { subscription: null, used: 25, limit: 100, resetsAt: now + 60_000 };
  for (const bad of [NaN, Infinity, -Infinity, 'not-a-number'] as const) {
    const bal = { ...valid, [field]: bad } as unknown as KiroBalance;
    expect(kiroQuotaWindows(bal, now), `${field}=${String(bad)}`).toBeNull();
  }
  // 字符串数字也不是有限数
  const numericString = { ...valid, [field]: '100' } as unknown as KiroBalance;
  expect(kiroQuotaWindows(numericString, now), `${field} 数字字符串`).toBeNull();
});

it('账号列表复用旧账号源，投影状态、loginId 与 kiroId（不用 loginId 代替 kiroId）', async () => {
  const h = makeHarness();
  const list = await h.host.accounts();
  expect(list).toEqual([
    { id: 'a', label: 'A', home: path.join(base, 'kirocli', 'a'), state: 'ready', isDefault: true,
      groupLabel: 'Kiro CLI', icon: 'kiro', loginId: 'kiro:a', kiroId: 'a' },
    { id: 'b', label: 'B', home: path.join(base, 'kirocli', 'b'), state: 'unknown', isDefault: false,
      groupLabel: 'Kiro CLI', icon: 'kiro', loginId: 'kiro:b', kiroId: 'b' },
    { id: 'nocred', label: 'NoCred', home: path.join(base, 'kirocli', 'nocred'), state: 'auth-required', isDefault: false,
      groupLabel: 'Kiro CLI', icon: 'kiro', loginId: 'kiro:nocred', kiroId: 'nocred' },
    { id: 'disabled', label: 'Disabled', home: path.join(base, 'kirocli', 'disabled'), state: 'disabled', isDefault: false,
      groupLabel: 'Kiro CLI', icon: 'kiro', loginId: 'kiro:disabled', kiroId: 'disabled' },
  ]);
  for (const a of list) expect(a.loginId).not.toBe(a.kiroId);
  expect(await h.host.defaultAccount()).toBe('a');

  h.checks.set('a', { usable: false, reason: '凭据已被 kiro.rs 停用' });
  h.checks.set('b', { usable: true, reason: null });
  expect(await h.host.defaultAccount()).toBe('b');
});

it('展示方法明确拒绝时不回退执行引用；未提供方法的旧账号源仍按引用展示', async () => {
  const h = makeHarness();
  h.accountSource.displayHome = vi.fn(() => null);
  expect(await h.host.accounts()).toEqual([]);
  expect(h.accountSource.displayHome).toHaveBeenCalledTimes(h.list.length);
  expect(h.accountSource.accountFor).not.toHaveBeenCalled();
  expect(h.accountSource.check).not.toHaveBeenCalled();
  delete h.accountSource.displayHome;
  expect((await h.host.accounts()).map(a => a.id)).toEqual(['a', 'b', 'nocred', 'disabled']);
});

it('有运行目标回调时仍展示缺凭据和停用行，但不能执行或当默认账号', async () => {
  const h = makeHarness();
  const root = path.join(base, 'cli');
  const rows = h.list.filter(row => row.id !== 'legacy');
  for (const row of rows) await writeAccountConfig(row.dir, { method: 'builderId', credentialId: 7, keyId: 1 });
  const listKiroAccounts = vi.fn(() => rows);
  const accountSource = new KirocliAccountSource({
    listKiroAccounts, root: () => root,
    runtimeTarget: id => id === 'a' ? undefined : { dir: path.join(base, id), generation: 2 },
    credentialState: id => id === 'disabled' ? 'disabled' : id === 'nocred' ? 'missing' : id === 'b' ? 'unknown' : 'ok',
  });
  const accountFor = vi.spyOn(accountSource, 'accountFor');
  const host = createKiroHost({ listKiroAccounts, accountSource, pool: { resolve: h.resolve }, tokens: h.tokens, service: h.service });
  const accounts = await host.accounts();
  expect(accounts.map(a => [a.id, a.label, a.state, a.isDefault, a.home])).toEqual([
    ['a', 'A', 'auth-required', false, path.join(root, 'a')],
    ['b', 'B', 'unknown', true, path.join(root, 'b')],
    ['nocred', 'NoCred', 'auth-required', false, path.join(root, 'nocred')],
    ['disabled', 'Disabled', 'disabled', false, path.join(root, 'disabled')],
  ]);
  expect(listKiroAccounts).toHaveBeenCalledTimes(2); // activeAccount 与列表各一次，不逐行枚举
  expect(accountFor).not.toHaveBeenCalled();
  expect(await host.defaultAccount()).toBeNull();
  for (const accountId of ['a', 'nocred', 'disabled']) {
    await expect(host.instances.forAccount({ ...refA, accountId })).rejects.toMatchObject({
      code: accountId === 'a' ? 'ACCOUNT_NOT_FOUND' : 'ACCOUNT_UNAVAILABLE',
    });
  }
  expect(h.resolve).not.toHaveBeenCalled();
  await host.instances.forAccount({ ...refA, accountId: 'b' });
  expect(h.resolve).toHaveBeenCalledOnce();
});

it('直接接真实 KirocliAccountSource 时，账号列表、登录态与账号配置里的 credentialId 一致', async () => {
  const dirs = {
    a: path.join(base, 'accounts', 'a'),
    b: path.join(base, 'accounts', 'b'),
    legacy: path.join(base, 'accounts', 'legacy'),
  };
  await writeAccountConfig(dirs.a, { method: 'builderId', credentialId: 7, keyId: 1 });
  await writeAccountConfig(dirs.b, { method: 'builderId', credentialId: 7, keyId: 1 });
  await writeAccountConfig(dirs.legacy, { method: 'apiKey', legacyPort: 9000 });
  const list = [
    { id: 'a', dir: dirs.a, label: 'A' },
    { id: 'b', dir: dirs.b, label: 'B' },
    { id: 'legacy', dir: dirs.legacy, label: 'Legacy' },
  ];
  const root = path.join(base, 'kirocli');
  const accountSource = new KirocliAccountSource({
    listKiroAccounts: () => list,
    credentialState: (id, dir) => id === 'a' ? 'ok' : id === 'b' ? 'missing' : 'ok',
    root: () => root,
  });
  const resolve = vi.fn(async (): Promise<KiroEndpoint> => ({
    namespaceId: 'ns-1', baseUrl: 'http://127.0.0.1:5001', group: 'a', credentialId: 7,
  }));
  const tokens = {
    apiKey: vi.fn(() => 'ksk_fixture_secret_value'),
    accessToken: vi.fn(async () => ({
      accessToken: 'fixture-access-token-secret', expiresAt: new Date(Date.now() + 600_000).toISOString(),
      authMethod: 'social' as const, provider: 'Google',
    })),
  };
  const service = {
    balance: vi.fn(async (): Promise<KiroBalance> => ({ subscription: null, used: 1, limit: 2, resetsAt: null })),
    cachedBalance: vi.fn((): KiroBalance | null => null),
  };
  const host = createKiroHost({ listKiroAccounts: () => list, accountSource, pool: { resolve }, tokens, service });
  const accounts = await host.accounts();
  expect(accounts.map(a => a.id)).toEqual(['a', 'b']);
  expect(accounts[0]).toMatchObject({
    id: 'a', label: 'A', home: path.join(root, 'a'), state: 'ready', isDefault: true,
    groupLabel: 'Kiro CLI', icon: 'kiro', loginId: 'kiro:a', kiroId: 'a',
  });
  expect(accounts[1]).toMatchObject({
    id: 'b', home: path.join(root, 'b'), state: 'auth-required', isDefault: false,
    groupLabel: 'Kiro CLI', icon: 'kiro', loginId: 'kiro:b', kiroId: 'b',
  });

  const access = await host.instances.forAccount({ machine: 'local', type: 'kirocli', accountId: 'a' });
  expect(access).toMatchObject({ url: 'http://127.0.0.1:5001', credentialId: 7 });
  expect(await access.apiKey()).toBe('ksk_fixture_secret_value');
  expect(await access.quota()).toEqual([{ id: 'monthly', label: '本月', usedPercent: 50 }]);
});

it('定位、旧会话和账号变化投影', async () => {
  const h = makeHarness();
  const bin = path.join(base, 'kiro-cli.exe');
  const env = { COSYEE_KIROCLI: bin };
  const off = () => {};
  const host = createKiroHost({ listKiroAccounts: () => h.list, accountSource: h.accountSource, pool: { resolve: h.resolve },
    tokens: h.tokens, service: h.service, env, watch: () => off,
    legacy: id => id === 's' ? { accountId: 'a', cwd: base, nativeId: 's' } : null });
  expect(await host.locate()).toBeUndefined();
  await writeFile(bin, '');
  expect(await host.locate()).toEqual({ command: bin });
  expect(await host.legacy('s')).toEqual({ native: { kind: 'acp', id: 's' }, accountId: 'a', cwd: base, kind: 'delegate' });
  expect(await host.legacy('x')).toBeNull();
  expect(host.watchAccounts!(() => {})).toBe(off);
  expect(h.host.watchAccounts).toBeUndefined();
  await expect(host.install()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
});
