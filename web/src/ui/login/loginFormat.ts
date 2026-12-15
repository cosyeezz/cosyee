// 「登录态」面板的纯函数：状态、剩余时间、下次刷新原因、排序。与渲染无关，便于单测。
import type { KeepLoginGroup, KeepLoginItem, SocialPlatform } from '@cosyee/shared';
import type { StatusDotTone } from '../kit';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** 到期前多久续期（与服务端一致） */
export const RENEW_LEAD_MS = 10 * MIN;
/** 24 小时内到期算「即将到期」 */
export const SOON_MS = DAY;

export type LoginStatusKey = 'paused' | 'not_logged_in' | 'cooldown' | 'logged_out' | 'risk' | 'soon' | 'ok' | 'error' | 'unchecked';

/** 社交站点展示顺序（与服务端 SOCIAL_SITES 一致）与色块：低彩度同明度，只换色相 */
export const SOCIAL_TILE: Record<SocialPlatform, { mark: string; hue: number }> = {
  bilibili: { mark: 'B', hue: 230 },
  douyin: { mark: '抖', hue: 330 },
  xiaohongshu: { mark: '红', hue: 20 },
  youtube: { mark: 'Y', hue: 30 },
  tiktok: { mark: 'T', hue: 190 },
  x: { mark: 'X', hue: 260 },
  linuxdo: { mark: 'L', hue: 75 },
  'wechat-mp': { mark: '公', hue: 150 },
};
const SOCIAL_ORDER = Object.keys(SOCIAL_TILE) as SocialPlatform[];

export const isSocial = (item: KeepLoginItem) => item.source === 'social';
/** 社交站点当前没登录（读不到登录态时不算） */
export const notLoggedIn = (item: KeepLoginItem) => isSocial(item) && item.socialLoggedIn === false;
/** 社交站点冷却截止时间；没在冷却为 null */
export function cooldownOf(item: KeepLoginItem, now: number): number | null {
  return item.cooldownUntil && item.cooldownUntil > now ? item.cooldownUntil : null;
}

export interface LoginStatus {
  key: LoginStatusKey;
  label: string;
  tone: StatusDotTone;
}

export function displayName(item: KeepLoginItem): string {
  if (item.alias?.trim()) return item.alias;
  const site = item.siteLabel || item.expectHost || item.name;
  if (item.account) return `${site} · ${item.account}`;
  return item.name && item.name !== site && item.name !== item.expectHost ? `${site} · ${item.name}` : site;
}

/** 登录 cookie 的到期时间；会话型或还没检查过时为 null */
export function expiresAt(item: KeepLoginItem): number | null {
  if (item.expiryKind === 'session') return null;
  return item.cookieExpiresAt ?? null;
}

function unconfirmedGoogle(item: KeepLoginItem) {
  // 兼容旧版将 Google 账号主页判成跨域退出的记录。
  return (item.lastResult === 'logged_out' && item.expectHost === 'accounts.google.com' &&
    item.finalUrl?.startsWith('https://myaccount.google.com/') && item.error?.includes('非预期域名')) ||
    (item.lastResult === 'error' && item.error === '未确认当前 Google 账号');
}

export function loginStatus(item: KeepLoginItem, now: number): LoginStatus {
  if (!item.enabled) return { key: 'paused', label: '已暂停', tone: 'muted' };
  if (notLoggedIn(item)) return { key: 'not_logged_in', label: '未登录', tone: 'muted' };
  if (cooldownOf(item, now)) return { key: 'cooldown', label: '冷却中', tone: 'warn' };
  if (unconfirmedGoogle(item)) return { key: 'unchecked', label: '未确认', tone: 'muted' };
  if (item.lastResult === 'logged_out') return { key: 'logged_out', label: '需登录', tone: 'danger' };
  if (item.lastResult === 'risk' || (item.backoffUntil && item.backoffUntil > now)) return { key: 'risk', label: '风控退避', tone: 'warn' };
  const exp = expiresAt(item);
  if (exp != null && exp <= now) return { key: 'logged_out', label: '已过期', tone: 'danger' };
  if (item.lastResult === 'error') return { key: 'error', label: '检查失败', tone: 'warn' };
  if (!item.lastResult) return { key: 'unchecked', label: '未检查', tone: 'muted' };
  if (exp != null && exp - now <= SOON_MS) return { key: 'soon', label: '即将到期', tone: 'warn' };
  return { key: 'ok', label: '正常', tone: 'ok' };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** 剩余时长：3 天 4 小时 / 5 小时 12 分 / 8 分 30 秒；过去的返回「已过期」 */
export function formatLeft(ms: number): string {
  if (ms <= 0) return '已过期';
  if (ms >= DAY) {
    const d = Math.floor(ms / DAY);
    const h = Math.floor((ms % DAY) / HOUR);
    return h && d < 30 ? `${d} 天 ${h} 小时` : `${d} 天`;
  }
  if (ms >= HOUR) {
    const h = Math.floor(ms / HOUR);
    const m = Math.floor((ms % HOUR) / MIN);
    return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
  }
  const m = Math.floor(ms / MIN);
  const s = Math.floor((ms % MIN) / 1000);
  return m ? `${m} 分 ${pad(s)} 秒` : `${s} 秒`;
}

/** 列表行和数字卡上的剩余时间文字 */
export function leftText(item: KeepLoginItem, now: number): string {
  if (notLoggedIn(item)) return '—';
  const exp = expiresAt(item);
  if (exp != null) return formatLeft(exp - now);
  if (item.expiryKind === 'session') return '会话型';
  return '未知';
}

/** 剩余时间的语气：已过期 danger、24 小时内 warn，其余不着色 */
export function leftTone(item: KeepLoginItem, now: number): StatusDotTone | 'plain' {
  if (!item.enabled || notLoggedIn(item)) return 'muted';
  const exp = expiresAt(item);
  if (exp == null) return 'muted';
  if (exp <= now) return 'danger';
  if (exp - now <= SOON_MS) return 'warn';
  return 'plain';
}

/** 列表行副标题：特殊状态写原因，否则写多久后刷新 */
export function listSub(item: KeepLoginItem, now: number, until: (ts: number) => string): string {
  const nx = nextInfo(item, now);
  if (notLoggedIn(item)) return '登录后自动续期';
  const cd = cooldownOf(item, now);
  if (item.enabled && cd) return `站点冷却，${until(cd)}恢复`;
  if (!item.enabled || item.deferredSince || nx.at == null) return nx.reason;
  if (item.backoffUntil && item.backoffUntil > now) return `风控退避，${until(item.backoffUntil)}再试`;
  return `${until(nx.at)}刷新`;
}

export interface NextInfo {
  /** 下次刷新时间；没有排期时为 null */
  at: number | null;
  /** 为什么是这个时间 */
  reason: string;
  /** 下限把刷新推到了到期之后 */
  late?: boolean;
}

export function nextInfo(item: KeepLoginItem, now: number): NextInfo {
  const at = item.nextDueAt ?? null;
  if (!item.enabled) return { at: null, reason: '已暂停' };
  if (notLoggedIn(item)) return { at: null, reason: '没登录，不访问站点' };
  const cd = cooldownOf(item, now);
  if (cd) return { at: Math.max(cd, at ?? 0), reason: '站点冷却中，期间不访问' };
  if (item.deferredSince) return { at, reason: '等你停手后续期' };
  if (item.backoffUntil && item.backoffUntil > now) return { at: item.backoffUntil, reason: '风控退避中' };
  if (at == null) return { at: null, reason: '待排期' };
  if (unconfirmedGoogle(item)) return { at, reason: '等待确认 Google 账号' };
  if (item.lastResult === 'logged_out') return { at, reason: '例行检查 · 需要你重新登录' };
  const exp = expiresAt(item);
  if (exp != null && at > exp) return { at, reason: '到期前来不及续期（两次刷新至少隔 30 分钟）', late: true };
  if (exp != null && item.renewState !== 'unchanged' && Math.abs(exp - RENEW_LEAD_MS - at) <= MIN) {
    return { at, reason: '到期前 10 分钟' };
  }
  return { at, reason: item.renewState === 'unchanged' ? '例行检查（上次续期未生效）' : '例行检查' };
}

export interface LastInfo {
  at: number | null;
  text: string;
  tone: StatusDotTone;
}

export function lastInfo(item: KeepLoginItem): LastInfo {
  const at = item.lastRefreshAt ?? item.lastCheckAt ?? null;
  if (at == null) return { at: null, text: '还没刷新过', tone: 'muted' };
  if (item.lastResult === 'risk') return { at, text: item.error ? `触发风控：${item.error}` : '触发风控', tone: 'warn' };
  if (unconfirmedGoogle(item)) return { at, text: '未确认当前 Google 账号', tone: 'muted' };
  if (item.lastResult === 'logged_out') return { at, text: '已掉线', tone: 'danger' };
  if (item.lastResult === 'error' && item.error) return { at, text: `失败：${item.error}`, tone: 'danger' };
  if (item.renewState === 'unchanged') return { at, text: '续期未生效', tone: 'warn' };
  if (item.renewState === 'extended') return { at, text: '已续期', tone: 'ok' };
  return { at, text: '登录正常', tone: 'ok' };
}

const RANK: Record<LoginStatusKey, number> = { logged_out: 0, risk: 1, cooldown: 1, soon: 2, error: 3, unchecked: 4, not_logged_in: 5, ok: 6, paused: 7 };

/** 需登录 > 风控 > 剩余时间升序；暂停的沉底 */
export function sortItems(items: KeepLoginItem[], now: number): KeepLoginItem[] {
  return [...items].sort((a, b) => {
    const ra = RANK[loginStatus(a, now).key];
    const rb = RANK[loginStatus(b, now).key];
    if (ra !== rb) return ra - rb;
    const ea = expiresAt(a) ?? Number.POSITIVE_INFINITY;
    const eb = expiresAt(b) ?? Number.POSITIVE_INFINITY;
    if (ea !== eb) return ea - eb;
    return displayName(a).localeCompare(displayName(b));
  });
}

/** 列表分组：社交站点按固定顺序，其余账号按状态排序 */
export function groupItems(items: KeepLoginItem[], now: number): { social: KeepLoginItem[]; accounts: KeepLoginItem[] } {
  const rank = (i: KeepLoginItem) => {
    const r = i.platform ? SOCIAL_ORDER.indexOf(i.platform) : -1;
    return r < 0 ? SOCIAL_ORDER.length : r;
  };
  return {
    social: items.filter(isSocial).sort((a, b) => rank(a) - rank(b)),
    accounts: sortItems(items.filter((i) => !isSocial(i)), now),
  };
}

export interface Group {
  key: string;
  items: KeepLoginItem[];
  lead: KeepLoginItem;
}

export function siteKey(item: KeepLoginItem): string {
  return isSocial(item) ? 'social:' + item.platform : 'host:' + item.expectHost;
}

/** 条目在对应浏览器身份下是否处于已登录态：社交看当前 socialLoggedIn，其余看最近检查正常且未过期（暂停不改变登录态） */
function isProfileLoggedIn(item: KeepLoginItem, now: number): boolean {
  if (isSocial(item)) return item.socialLoggedIn === true;
  if (item.lastResult !== 'ok') return false;
  const exp = expiresAt(item);
  return exp == null || exp > now;
}

/** 同站点（跨账号）按浏览器身份去重：byProfile 含未登录，loggedIn 仅含已登录且默认身份在前 */
export function siteProfiles(
  item: KeepLoginItem,
  items: readonly KeepLoginItem[],
  now: number,
): { loggedIn: KeepLoginItem[]; byProfile: Map<string, KeepLoginItem> } {
  const targetSite = siteKey(item);
  const targetAccount = (item.account ?? '').toLowerCase();
  const byProfile = new Map<string, KeepLoginItem>();
  const ranks = new Map<string, number>();

  const consider = (cand: KeepLoginItem) => {
    if (siteKey(cand) !== targetSite) return;
    const rank = (isProfileLoggedIn(cand, now) ? 4 : 0)
      + (cand.id === item.id ? 2 : 0)
      + ((cand.account ?? '').toLowerCase() === targetAccount ? 1 : 0);
    const prev = ranks.get(cand.profile);
    if (prev === undefined || rank > prev) {
      byProfile.set(cand.profile, cand);
      ranks.set(cand.profile, rank);
    }
  };

  let sawItem = false;
  for (const cand of items) {
    if (cand.id === item.id) sawItem = true;
    consider(cand);
  }
  if (!sawItem) consider(item);

  const loggedIn: KeepLoginItem[] = [];
  for (const [profile, entry] of byProfile) {
    if ((ranks.get(profile) ?? 0) < 4) continue;
    if (profile === 'default') loggedIn.unshift(entry);
    else loggedIn.push(entry);
  }
  return { loggedIn, byProfile };
}

export function urlLock(item: KeepLoginItem): string | null {
  if (isSocial(item)) return '社交站点的网址固定，用来识别登录状态';
  if (item.source === 'mail') return '网址跟随邮箱账号的网页登录地址，去『管理邮箱』改';
  if (item.vaultItemId) return '网址跟随隐私账号，去『账号』里改';
  return null;
}

export const OTHER_GROUP = '__other__';

export function bucketRows(rows: { social: Group[]; accounts: Group[] }, groups: KeepLoginGroup[]) {
  const buckets: Array<{ id: string; name: string; rows: Group[]; virtual?: true }> =
    groups.map(({ id, name }) => ({ id, name, rows: [] }));
  const targets = new Map<string, Group[]>();
  groups.forEach(({ sites }, index) => {
    for (const key of sites) if (!targets.has(key)) targets.set(key, buckets[index]!.rows);
  });
  const other: Group[] = [];
  for (const row of [...rows.social, ...rows.accounts]) {
    (targets.get(siteKey(row.lead)) ?? other).push(row);
  }
  if (other.length) buckets.push({ id: OTHER_GROUP, name: '其他', rows: other, virtual: true });
  return buckets;
}

export function migrateSiteKey(groups: KeepLoginGroup[], oldKey: string, newKey: string): KeepLoginGroup[] {
  const seen = new Set<string>();
  return groups.map(group => {
    const sites: string[] = [];
    for (const key of group.sites) {
      const next = key === oldKey ? newKey : key;
      if (!seen.has(next)) sites.push(next);
      seen.add(next);
    }
    return { ...group, sites };
  });
}

export function moveSite(groups: KeepLoginGroup[], key: string, groupId: string): KeepLoginGroup[] {
  return groups.map(group => {
    const sites = group.sites.filter(site => site !== key);
    if (groupId !== OTHER_GROUP && group.id === groupId) sites.push(key);
    return { ...group, sites };
  });
}

export function groupKey(item: KeepLoginItem) {
  return isSocial(item) ? `social:${item.platform}` : `${item.expectHost}|${(item.account ?? '').toLowerCase()}`;
}

export function mergeGroups(items: KeepLoginItem[], now: number, label = (id: string) => id) {
  const groups = new Map<string, Group>();
  for (const item of sortItems(items, now)) {
    const key = groupKey(item);
    const group = groups.get(key);
    if (group) group.items.push(item);
    else groups.set(key, { key, items: [item], lead: item });
  }
  for (const group of groups.values()) {
    group.items.sort((a, b) => Number(b.profile === 'default') - Number(a.profile === 'default')
      || label(a.profile).localeCompare(label(b.profile)));
  }
  const leads = groupItems(Array.from(groups.values(), g => g.lead), now);
  const lookup = (item: KeepLoginItem) => groups.get(groupKey(item))!;
  return { social: leads.social.map(lookup), accounts: leads.accounts.map(lookup) };
}

export function filterLogins(items: KeepLoginItem[], now: number, query: string, filter: 'all' | 'ok' | 'bad' | 'paused') {
  const term = query.trim().toLowerCase();
  const counts = { all: 0, ok: 0, bad: 0, paused: 0 };
  const matches = items.filter(it => {
    if (term && ![displayName(it), it.account, it.url, it.name, it.siteLabel].join(' ').toLowerCase().includes(term)) return false;
    const { key } = loginStatus(it, now);
    const state = key === 'ok' || key === 'paused' ? key : 'bad';
    counts.all++;
    counts[state]++;
    return filter === 'all' || filter === state;
  });
  return { counts, matches };
}

export interface Summary { ok: number; loggedOut: number; soon: number; risk: number }

export function summarize(items: KeepLoginItem[], now: number): Summary {
  const s: Summary = { ok: 0, loggedOut: 0, soon: 0, risk: 0 };
  for (const it of items) {
    const k = loginStatus(it, now).key;
    if (k === 'ok') s.ok += 1;
    else if (k === 'logged_out') s.loggedOut += 1;
    else if (k === 'soon') s.soon += 1;
    else if (k === 'risk' || k === 'cooldown') s.risk += 1;
  }
  return s;
}

/** 当前用来判断到期的 cookie 名，以及它是手动指定还是自动识别 */
export function activeCookie(item: KeepLoginItem): { name: string; pinned: boolean } | null {
  if (item.loginCookie) return { name: item.loginCookie, pinned: true };
  if (item.detectedCookie) return { name: item.detectedCookie, pinned: false };
  return null;
}

/** 定时任务里这条账号的任务 id */
export const refreshJobId = (id: string) => `browser.keepLogin.refresh:${id}`;
