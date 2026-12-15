import { expect, it } from 'vitest';
import { formatProfileMatch, resolveProfilesForUrl } from './profileMatch.js';

const url = 'https://www.bilibili.com';
const profiles = ['default', 'work'].map(id => ({ id, name: id, running: id === 'default', url }));
const now = 1_700_000_000_000;

const baseItem = {
  profile: 'work',
  url: 'https://www.bilibili.com',
  siteId: 'bilibili.com',
  account: 'User',
  status: 'in' as const,
  reason: '已登录',
  confirmedAt: now - 10_000,
  manual: false,
  conflict: false,
};

it('仅推荐近期自动核验一致且无冲突/冷却的唯一身份，多账号未指定时不自动推荐', async () => {
  const keepLogin = { listView: async () => [baseItem] };
  const result = await resolveProfilesForUrl(url, { profiles, keepLogin, now: () => now });
  expect(result.recommended).toBe('work');
  expect(formatProfileMatch(result, false, false)).toContain(`confirmedAt=${baseItem.confirmedAt}`);
  expect(formatProfileMatch(result, false, true)).toBe('[profile] www.bilibili.com 在身份「work」(work) 已登录；需要时加 --profile work\n');

  const both = {
    profiles,
    now: () => now,
    keepLogin: { listView: async () => [baseItem, { ...baseItem, profile: 'default', account: 'other' }] },
  };
  expect((await resolveProfilesForUrl(url, both)).recommended).toBeNull();
  expect((await resolveProfilesForUrl(url, both, 'USER')).recommended).toBe('work');
  expect((await resolveProfilesForUrl(url, both, 'missing')).candidates).toEqual([]);
});

it('手动确认、超期、冷却、冲突、规则分叉、掉线或账号不符均不得作为 AI 自动选用依据', async () => {
  const cases = [
    { ...baseItem, manual: true },
    { ...baseItem, confirmedAt: now - 25 * 3_600_000 },
    { ...baseItem, cooldownUntil: now + 60_000 },
    { ...baseItem, conflict: true },
    { ...baseItem, ruleForked: true },
    { ...baseItem, status: 'out' as const },
    { ...baseItem, status: 'mismatch' as const },
    { ...baseItem, status: 'unknown' as const },
    { ...baseItem, status: 'error' as const },
  ];
  for (const item of cases) {
    const res = await resolveProfilesForUrl(url, {
      profiles,
      now: () => now,
      keepLogin: { listView: async () => [item] },
    });
    expect(res.recommended).toBeNull();
    expect(formatProfileMatch(res, false, true)).toBe('');
  }
});

it('裸域与 www 及内置同站域名（如 Google 入口与个人主页）正确匹配', async () => {
  const keepLogin = {
    listView: async () => [
      { ...baseItem, url: 'https://bilibili.com', siteId: 'bilibili.com' },
      { ...baseItem, url: 'https://accounts.google.com', siteId: 'google.com', account: 'a@example.org' },
    ],
  };
  const bili = await resolveProfilesForUrl('https://www.bilibili.com/video/1', { profiles, keepLogin, now: () => now });
  expect(bili.recommended).toBe('work');

  const google = await resolveProfilesForUrl('https://myaccount.google.com/', { profiles, keepLogin, now: () => now });
  expect(google.recommended).toBe('work');

  const fake = await resolveProfilesForUrl('https://fakebilibili.com', { profiles, keepLogin, now: () => now });
  expect(fake.candidates).toEqual([]);
});
