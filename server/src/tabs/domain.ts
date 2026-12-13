import { isIP } from 'node:net';
import { getDomain } from 'tldts';
import { TABS_DEFAULT_THRESHOLD_DAYS, TABS_MIN_THRESHOLD_DAYS, TABS_RELAXED_THRESHOLD_DAYS,
  TABS_RESTORE_COUNT, TABS_RESTORE_WINDOW_DAYS, TABS_TIGHTEN_AFTER_DAYS } from '@cosyee/shared';

export const defaults = [
  'gmail.com', 'google.com', 'outlook.com', 'live.com', 'hotmail.com', 'office.com', 'qq.com',
  '163.com', '126.com', 'icloud.com', 'yahoo.com', 'proton.me', 'foxmail.com',
  'icbc.com.cn', 'ccb.com', 'boc.cn', 'boc.com.cn', 'abchina.com', 'cmbchina.com', 'bankcomm.com',
  'chase.com', 'bankofamerica.com', 'wellsfargo.com', 'citi.com', 'hsbc.com', 'paypal.com',
  'localhost', '.local', '.internal', '.lan', '.corp',
];

export function site(host: string) {
  return getDomain(host) ?? host;
}

export function webUrl(raw: string) {
  try {
    const u = new URL(raw);
    if (/^https?:$/.test(u.protocol)) {
      u.hostname = u.hostname.replace(/\.+$/, '');
      return u;
    }
  } catch { /* 非网页 */ }
}

export function checkSites(urls: string[], exclusions: () => unknown[]) {
  try {
    const blocked = new Set(exclusions().map(value => {
      if (typeof value !== 'string') throw new Error();
      const raw = value.trim().replace(/^\./, '');
      const u = webUrl(raw.includes('://') ? raw : 'https://' + raw);
      if (!u) throw new Error();
      return site(u.hostname);
    }));
    return Object.fromEntries(urls.map(raw => {
      const host = webUrl(raw)?.hostname;
      const allowed = !!host && !!getDomain(host) && !isIP(host) && !host.startsWith('[')
        && !/(^|\.)(localhost|local|internal|lan|corp)$/.test(host)
        && !blocked.has(site(host)) && !host.split('.').some((_, i, parts) => blocked.has(parts.slice(i).join('.')));
      return [raw, allowed];
    }));
  } catch {
    return Object.fromEntries(urls.map(url => [url, false]));
  }
}

const day = 86400000;
export type History = { count: number; since: number };

export function learn(days: number | null | undefined, history: History | undefined, archivedAt: number, now: number, restore: boolean) {
  const state = history ?? { count: 0, since: 0 };
  const current = days === undefined ? TABS_DEFAULT_THRESHOLD_DAYS : days;
  if (restore) {
    state.since = now;
    if (now >= archivedAt && now - archivedAt <= TABS_RESTORE_WINDOW_DAYS * day && ++state.count >= TABS_RESTORE_COUNT) {
      state.count = 0;
      days = current === null || current >= TABS_RELAXED_THRESHOLD_DAYS ? null
        : current < TABS_DEFAULT_THRESHOLD_DAYS ? TABS_DEFAULT_THRESHOLD_DAYS : TABS_RELAXED_THRESHOLD_DAYS;
    }
  } else if (current !== null && !state.count && archivedAt >= state.since && now - archivedAt >= TABS_TIGHTEN_AFTER_DAYS * day) {
    days = current > TABS_DEFAULT_THRESHOLD_DAYS ? TABS_DEFAULT_THRESHOLD_DAYS : TABS_MIN_THRESHOLD_DAYS;
    state.since = now;
  }
  return { days, state };
}
