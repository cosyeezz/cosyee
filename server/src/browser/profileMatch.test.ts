import { expect, it, vi } from 'vitest';
import { formatProfileMatch, resolveProfilesForUrl } from './profileMatch.js';

const url = 'https://www.bilibili.com';
const profiles = ['default', 'work'].map(id => ({ id, name: id, running: id === 'default', url }));
const item = { profile: 'work', account: 'User', expectHost: 'www.bilibili.com', lastResult: 'ok' as const, lastCheckAt: 123 };

it('同身份多个强来源只推荐一次，多个身份先按账号过滤', async () => {
  const keepLogin = { listView: async () => [item] };
  const loginStates = async (id: string) => ({
    states: { bilibili: id === 'work' } as import('./loginState.js').LoginStateResult['states'],
    checkedAt: 456, source: 'cache' as const,
  });
  const deps = { profiles, keepLogin, loginStates };
  const result = await resolveProfilesForUrl(url, deps);
  expect(result.recommended).toBe('work');
  expect(formatProfileMatch(result, true, false)).toContain('lastCheckAt=123');
  expect(formatProfileMatch(result, true, true)).toBe('[profile] www.bilibili.com 在身份「work」(work) 已登录；需要时加 --profile work\n');
  expect(result.candidates.filter(c => c.strong).map(c => c.lastCheckAt)).toEqual([123, 456]);
  const both = { ...deps, keepLogin: { listView: async () => [item, { ...item, profile: 'default', account: 'other' }] } };
  expect((await resolveProfilesForUrl(url, both)).recommended).toBeNull();
  expect((await resolveProfilesForUrl(url, both, 'USER')).recommended).toBe('work');
  expect((await resolveProfilesForUrl(url, both, 'missing')).candidates).toEqual([]);
});

it('已退出、绑定凭据和当前页不推荐，锁定时不读保险箱', async () => {
  const vault = { isEnabled: () => true, isLocked: () => false, listItems: vi.fn(() => [{ params: {
    'login.profile': 'work', 'login.url': ['https://other.test', url], 'login.username': 'User', 'login.password': 'secret',
  } }]) };
  const keepLogin = { listView: async () => [{ ...item, lastResult: 'logged_out' as const }] };
  const deps = { profiles, keepLogin, vault };
  const result = await resolveProfilesForUrl(url, deps);
  expect(result.recommended).toBeNull();
  expect(formatProfileMatch(result, false, true)).toBe('');
  expect(result.candidates.map(c => c.source)).toEqual(['keepLogin', 'tab', 'vault']);
  expect(JSON.stringify(result)).not.toContain('secret');
  vault.isLocked = () => true;
  expect((await resolveProfilesForUrl(url, deps)).candidates).toHaveLength(2);
  expect((await resolveProfilesForUrl('https://fakebilibili.com', deps)).candidates).toEqual([]);
  expect(vault.listItems).toHaveBeenCalledTimes(1);
});

it('登录态记录存裸域、网址带 www. 时也算同站', async () => {
  const keepLogin = { listView: async () => [{ ...item, expectHost: 'bilibili.com' }] };
  const result = await resolveProfilesForUrl(url, { profiles, keepLogin });
  expect(result.recommended).toBe('work');
  const tab = [{ id: 'work', name: 'work', running: true, url: 'https://www.bilibili.com/video/1' }];
  expect((await resolveProfilesForUrl('https://bilibili.com', { profiles: tab })).candidates.map(c => c.source)).toEqual(['tab']);
});
