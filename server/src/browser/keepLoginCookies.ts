import type { KeepLoginCookieInfo, KeepLoginItem } from '@cosyee/shared';
import { SOCIAL_SITES } from './sites.js';

const HOUR = 3_600_000;
const rules = [
  { cookieDomain: 'google.com', name: 'Google', loginCookies: ['SID', '__Secure-1PSID', '__Secure-3PSID', 'SAPISID'] },
  ...['live.com', 'microsoft.com'].map(cookieDomain => ({
    cookieDomain, name: 'Microsoft', loginCookies: ['ESTSAUTHPERSISTENT', 'ESTSAUTH'],
  })),
  { cookieDomain: 'github.com', name: 'GitHub', loginCookies: ['user_session'] },
  ...SOCIAL_SITES,
];
const ignored = /^(?:_ga|_gcl|__utm|_hj|(?:_gid|_fbp|_clck|_clsk|NID|AEC|1P_JAR|OTZ|__cf_bm|cf_clearance)$)/i;

export function hostMatches(host: string, domain: string): boolean {
  const normalize = (s: string) => s.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  const h = normalize(host);
  const d = normalize(domain);
  return !!d && (h === d || h.endsWith('.' + d));
}

const ruleFor = (host: string) => rules.find(rule => hostMatches(host, rule.cookieDomain));
export const siteLabelFor = (host: string) => ruleFor(host)?.name ?? host;
export const extractAccountFromTitle = (title: string) =>
  title.match(/[\w.+%-]+@[\w.-]+\.[a-z]{2,}/i)?.[0];

export function pickLoginCookie(cookies: readonly KeepLoginCookieInfo[], host: string, pinned?: string, now = Date.now()):
  { name?: string; expiresAt?: number; kind: 'session' | 'cookie' } {
  let candidates = cookies.filter(c => hostMatches(host, c.domain) && (c.expiresAt === null || c.expiresAt > now));
  const names = pinned ? [pinned] : ruleFor(host)?.loginCookies;
  if (names) {
    candidates = candidates.filter(c => names.includes(c.name));
  } else {
    candidates = candidates.filter(c => !ignored.test(c.name) && (c.expiresAt === null || c.expiresAt >= now + HOUR));
    if (candidates.some(c => c.httpOnly)) candidates = candidates.filter(c => c.httpOnly);
  }
  const first = candidates.sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity))[0];
  if (!first || first.expiresAt === null) return { name: first?.name, kind: 'session' };
  return { name: first.name, expiresAt: first.expiresAt, kind: 'cookie' };
}

export function expiryRefreshAt(item: Partial<KeepLoginItem>): number {
  return item.expiryKind === 'cookie' && item.cookieExpiresAt && item.lastResult !== 'logged_out'
    && item.renewState !== 'unchanged' ? item.cookieExpiresAt - 600_000 : Infinity;
}

export function computeNextRefreshAt(item: Partial<KeepLoginItem>, now: number, random = Math.random): number {
  const routine = (item.lastCheckAt ?? now) + Math.round(((item.intervalHours ?? 24) + 2 * random()) * HOUR);
  return Math.max(Math.min(routine, expiryRefreshAt(item)), item.backoffUntil ?? 0,
    item.lastRefreshAt === undefined ? 0 : item.lastRefreshAt + HOUR / 2);
}

export function renewalResult(previous: number, current?: number) {
  return current !== undefined && current >= previous + 60_000 ? 'extended' : 'unchanged';
}
