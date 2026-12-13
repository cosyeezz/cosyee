import { expect, it } from 'vitest';
import { day, idleTab } from './idle';
import type { TabsSettingsResponse } from '@cosyee/shared';

const tab = { id: 3, url: 'https://sub.example.co.uk/a', lastAccessed: day };
const now = day * 8;
it('默认七天，五次访问排除，缺少访问时间回退到激活记录', () => {
  expect(idleTab(tab, 4, now)?.dueAt).toBe(now);
  expect(idleTab(tab, 5, now)).toBeUndefined();
  const missing = { ...tab, lastAccessed: undefined };
  expect(idleTab(missing, 0, now)).toBeUndefined();
  expect(idleTab(missing, 0, now, day)?.dueAt).toBe(now);
});
it.each(['active', 'pinned', 'audible', 'incognito'])('排除 %s', key => {
  expect(idleTab({ ...tab, [key]: true }, 0, now)).toBeUndefined();
});
it('站点门槛覆盖默认值，调试仍尊重禁用', () => {
  const settings: TabsSettingsResponse = { siteThresholds: { 'example.co.uk': 14 }, profileId: 'p',
    defaultThresholdDays: 7, excludedSites: [], visibleProfiles: [] };
  expect(idleTab(tab, 0, now, undefined, settings)?.dueAt).toBe(day * 15);
  expect(idleTab(tab, 0, now, undefined, settings, 1)?.dueAt).toBe(day + 60000);
  settings.siteThresholds['example.co.uk'] = null;
  expect(idleTab(tab, 0, now, undefined, settings, 1)).toBeUndefined();
});
