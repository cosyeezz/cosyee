import { getDomain } from 'tldts';
import { TABS_DEFAULT_THRESHOLD_DAYS, TABS_FREQUENT_VISITS, type TabsSettingsResponse } from '@cosyee/shared';

export const day = 86400000;
export function site(url: string) {
  return getDomain(url) || new URL(url).hostname;
}
export interface IdleTab {
  id: number;
  url: string;
  title: string;
  lastActiveAt: number;
  dueAt: number;
}

export function idleTab(tab: Partial<chrome.tabs.Tab>, visits: number, now: number,
  activated?: number, settings?: TabsSettingsResponse, minutes?: number): IdleTab | undefined {
  if (tab.id == null || !tab.url || !/^https?:\/\//i.test(tab.url) || tab.incognito ||
      tab.active || tab.pinned || tab.audible || tab.pendingUrl || visits >= TABS_FREQUENT_VISITS) return;
  const raw = tab.lastAccessed ?? activated;
  // Chrome 的 lastAccessed 带小数毫秒，服务端按整数存。
  const lastActiveAt = raw == null ? undefined : Math.floor(raw);
  if (lastActiveAt == null || lastActiveAt >= now) return;
  const threshold = settings?.siteThresholds[site(tab.url)];
  if (threshold === null) return;
  const debug = minutes ?? settings?.debugThresholdMinutes;
  const delay = debug ? debug * 60000 :
    (threshold ?? settings?.defaultThresholdDays ?? TABS_DEFAULT_THRESHOLD_DAYS) * day;
  return { id: tab.id, url: tab.url, title: tab.title || tab.url, lastActiveAt, dueAt: lastActiveAt + delay };
}