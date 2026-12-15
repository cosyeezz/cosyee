import { describe, expect, it } from 'vitest';
import type { KeepLoginItem } from '@cosyee/shared';
import { bucketRows, migrateSiteKey, moveSite, OTHER_GROUP, siteKey, siteProfiles, urlLock, activeCookie, displayName, filterLogins, formatLeft, groupItems, groupKey, mergeGroups, lastInfo, leftText, leftTone, listSub, loginStatus, nextInfo, sortItems, summarize } from './loginFormat';

const NOW = 1_800_000_000_000;
const M = 60_000;
const H = 60 * M;
const D = 24 * H;

const item = (p: Partial<KeepLoginItem> = {}): KeepLoginItem => ({
  id: 'a',
  profile: 'default',
  name: 'mail.google.com',
  url: 'https://mail.google.com/',
  expectHost: 'mail.google.com',
  logoutHosts: [],
  intervalHours: 24,
  enabled: true,
  source: 'manual',
  ...p,
});

describe('loginFormat', () => {
  it('站点键不含账号，别名优先，网址锁定按来源判断', () => {
    const social = item({ source: 'social', platform: 'x', vaultItemId: 'v' });
    expect(siteKey(social)).toBe('social:x');
    expect(siteKey(item({ account: 'a' }))).toBe('host:mail.google.com');
    expect(displayName(item({ account: 'a', alias: '邮箱' }))).toBe('邮箱');
    expect(displayName(item({ alias: ' ' }))).toBe(displayName(item()));
    expect(urlLock(social)).toBe('社交站点的网址固定，用来识别登录状态');
    expect(urlLock(item({ source: 'mail', vaultItemId: 'v' }))).toBe('网址跟随邮箱账号的网页登录地址，去『管理邮箱』改');
    expect(urlLock(item({ vaultItemId: 'v' }))).toBe('网址跟随隐私账号，去『账号』里改');
    expect(urlLock(item())).toBeNull();
  });

  it('按首次归属分组，保留空组和行顺序，其他按需出现', () => {
    const rows = mergeGroups([item({ source: 'social', platform: 'x' }), item(), item({ account: 'b' })], NOW);
    const groups = [{ id: '1', name: 'A', sites: ['host:mail.google.com'] },
      { id: '2', name: 'B', sites: ['host:mail.google.com'] }];
    expect(bucketRows(rows, groups)).toEqual([
      { id: '1', name: 'A', rows: rows.accounts }, { id: '2', name: 'B', rows: [] },
      { id: OTHER_GROUP, name: '其他', virtual: true, rows: rows.social },
    ]);
    groups[0]!.sites.push('social:x');
    const result = bucketRows(rows, groups);
    expect(result).toHaveLength(2);
    expect(result[0]?.rows).toEqual([...rows.social, ...rows.accounts]);
  });

  it('迁移去重、移动和移到其他均不修改原数组', () => {
    const groups = [{ id: '1', name: 'A', sites: ['host:a'] }, { id: '2', name: 'B', sites: ['host:b'] }];
    expect(migrateSiteKey(groups, 'host:a', 'host:b').map(g => g.sites)).toEqual([['host:b'], []]);
    expect(moveSite(groups, 'host:a', '2').map(g => g.sites)).toEqual([[], ['host:b', 'host:a']]);
    expect(moveSite(groups, 'host:a', OTHER_GROUP).map(g => g.sites)).toEqual([[], ['host:b']]);
    expect(groups[0]?.sites).toEqual(['host:a']);
  });

  it('按平台或主机与账号合并，默认身份在前，优先展示需处理项', () => {
    const a = item({ account: 'USER', lastResult: 'ok' });
    const b = item({ id: 'b', account: 'user', profile: 'work', lastResult: 'logged_out' });
    const social = item({ source: 'social', platform: 'bilibili', socialLoggedIn: true, lastResult: 'ok' });
    expect(groupKey(a)).toBe('mail.google.com|user');
    expect(groupKey(social)).toBe('social:bilibili');
    const rows = [a, b, item({ id: 'c', account: 'other', enabled: false })];
    const groups = mergeGroups([...rows, social, { ...social, profile: 'work', account: 'other', socialLoggedIn: false }], NOW);
    expect(groups.social).toHaveLength(1);
    expect(groups.social[0]?.lead.profile).toBe('work');
    expect(groups.accounts.map(g => g.lead.id)).toEqual(['b', 'c']);
    expect(groups.accounts[0]?.items).toEqual([a, b]);
    expect(filterLogins(rows, NOW, 'USER', 'bad')).toEqual({
      counts: { all: 2, ok: 1, bad: 1, paused: 0 }, matches: [b],
    });
  });
  it('displayName：站点 · 账号；没账号时不重复主机名', () => {
    expect(displayName(item({ siteLabel: 'Google', account: 'x@gmail.com' }))).toBe('Google · x@gmail.com');
    expect(displayName(item({ siteLabel: 'Google' }))).toBe('Google');
    expect(displayName(item({ siteLabel: 'Google', name: '工作邮箱' }))).toBe('Google · 工作邮箱');
  });

  it('loginStatus：暂停 > 需登录 > 风控 > 过期 > 即将到期 > 正常', () => {
    expect(loginStatus(item({ enabled: false, lastResult: 'logged_out' }), NOW).key).toBe('paused');
    expect(loginStatus(item({ lastResult: 'logged_out' }), NOW).key).toBe('logged_out');
    expect(loginStatus(item({ lastResult: 'ok', backoffUntil: NOW + H }), NOW).key).toBe('risk');
    expect(loginStatus(item({ lastResult: 'ok', expiryKind: 'cookie', cookieExpiresAt: NOW - 1 }), NOW).label).toBe('已过期');
    expect(loginStatus(item({ lastResult: 'ok', expiryKind: 'cookie', cookieExpiresAt: NOW + 5 * H }), NOW).key).toBe('soon');
    expect(loginStatus(item({ lastResult: 'ok', expiryKind: 'cookie', cookieExpiresAt: NOW + 5 * D }), NOW).key).toBe('ok');
    expect(loginStatus(item({ lastResult: 'ok', expiryKind: 'session', cookieExpiresAt: NOW + 5 * H }), NOW).key).toBe('ok');
    expect(loginStatus(item(), NOW).key).toBe('unchecked');
  });

  it('formatLeft 按量级取单位', () => {
    expect(formatLeft(-1)).toBe('已过期');
    expect(formatLeft(3 * D + 4 * H)).toBe('3 天 4 小时');
    expect(formatLeft(400 * D)).toBe('400 天');
    expect(formatLeft(5 * H + 12 * M)).toBe('5 小时 12 分');
    expect(formatLeft(8 * M + 5_000)).toBe('8 分 05 秒');
    expect(formatLeft(30_000)).toBe('30 秒');
  });

  it('nextInfo 给出原因', () => {
    const exp = NOW + 2 * H;
    expect(nextInfo(item({ expiryKind: 'cookie', cookieExpiresAt: exp, nextDueAt: exp - 10 * M }), NOW).reason).toBe('到期前 10 分钟');
    expect(nextInfo(item({ expiryKind: 'cookie', cookieExpiresAt: exp, nextDueAt: exp + 5 * M }), NOW).late).toBe(true);
    expect(nextInfo(item({ nextDueAt: NOW + H }), NOW).reason).toBe('例行检查');
    expect(nextInfo(item({ nextDueAt: NOW + H, renewState: 'unchanged', expiryKind: 'cookie', cookieExpiresAt: NOW + H + 10 * M }), NOW).reason).toContain('续期未生效');
    expect(nextInfo(item({ nextDueAt: NOW + H, deferredSince: NOW - M }), NOW).reason).toBe('等你停手后续期');
    expect(nextInfo(item({ nextDueAt: NOW + H, backoffUntil: NOW + 6 * H }), NOW)).toEqual({ at: NOW + 6 * H, reason: '风控退避中' });
    expect(nextInfo(item({ enabled: false, nextDueAt: NOW + H }), NOW).at).toBeNull();
  });

  it('listSub：特殊状态写原因，否则写多久后刷新', () => {
    const until = (ts: number) => `${Math.round((ts - NOW) / H)} 小时后`;
    expect(listSub(item({ nextDueAt: NOW + 3 * H }), NOW, until)).toBe('3 小时后刷新');
    expect(listSub(item({ nextDueAt: NOW + 3 * H, deferredSince: NOW }), NOW, until)).toBe('等你停手后续期');
    expect(listSub(item({ enabled: false }), NOW, until)).toBe('已暂停');
  });

  it('lastInfo 区分已续期 / 续期未生效 / 失败', () => {
    expect(lastInfo(item()).text).toBe('还没刷新过');
    expect(lastInfo(item({ lastCheckAt: NOW, lastResult: 'ok', renewState: 'extended' })).text).toBe('已续期');
    expect(lastInfo(item({ lastCheckAt: NOW, lastResult: 'ok', renewState: 'unchanged' })).tone).toBe('warn');
    expect(lastInfo(item({ lastCheckAt: NOW, lastResult: 'error', error: '超时' })).text).toBe('失败：超时');
  });

  it('leftTone 只看到期时间', () => {
    expect(leftTone(item({ expiryKind: 'cookie', cookieExpiresAt: NOW + 100 * D, lastResult: 'risk' }), NOW)).toBe('plain');
    expect(leftTone(item({ expiryKind: 'cookie', cookieExpiresAt: NOW + H }), NOW)).toBe('warn');
    expect(leftTone(item({ expiryKind: 'cookie', cookieExpiresAt: NOW - H }), NOW)).toBe('danger');
  });

  it('sortItems：需登录 > 风控 > 剩余时间升序，暂停沉底', () => {
    const list = [
      item({ id: 'off', enabled: false }),
      item({ id: 'long', lastResult: 'ok', expiryKind: 'cookie', cookieExpiresAt: NOW + 100 * D }),
      item({ id: 'short', lastResult: 'ok', expiryKind: 'cookie', cookieExpiresAt: NOW + 50 * D }),
      item({ id: 'risk', lastResult: 'risk' }),
      item({ id: 'out', lastResult: 'logged_out' }),
    ];
    expect(sortItems(list, NOW).map((i) => i.id)).toEqual(['out', 'risk', 'short', 'long', 'off']);
    expect(summarize(list, NOW)).toEqual({ ok: 2, loggedOut: 1, soon: 0, risk: 1 });
  });

  it('activeCookie：手动指定优先', () => {
    expect(activeCookie(item({ detectedCookie: 'SID', loginCookie: 'X' }))).toEqual({ name: 'X', pinned: true });
    expect(activeCookie(item({ detectedCookie: 'SID' }))).toEqual({ name: 'SID', pinned: false });
    expect(activeCookie(item())).toBeNull();
  });

  describe('社交站点固定条目', () => {
    const soc = (platform: NonNullable<KeepLoginItem['platform']>, p: Partial<KeepLoginItem> = {}) =>
      item({ id: 'social_' + platform, source: 'social', platform, name: platform, siteLabel: platform, ...p });
    const until = (ts: number) => `${Math.round((ts - NOW) / M)} 分钟后`;

    it('分组：社交站点按固定顺序在前，其余账号照旧按状态排序', () => {
      const g = groupItems([
        item({ id: 'ok', lastResult: 'ok' }), soc('x'), soc('bilibili'), item({ id: 'bad', lastResult: 'logged_out' }), soc('douyin'),
      ], NOW);
      expect(g.social.map((i) => i.id)).toEqual(['social_bilibili', 'social_douyin', 'social_x']);
      expect(g.accounts.map((i) => i.id)).toEqual(['bad', 'ok']);
    });

    it('未登录：灰色「未登录」，不排期、不算需登录', () => {
      const it0 = soc('bilibili', { socialLoggedIn: false, lastResult: 'logged_out', nextDueAt: NOW + H });
      expect(loginStatus(it0, NOW)).toMatchObject({ key: 'not_logged_in', label: '未登录', tone: 'muted' });
      expect(nextInfo(it0, NOW)).toEqual({ at: null, reason: '没登录，不访问站点' });
      expect(listSub(it0, NOW, until)).toBe('登录后自动续期');
      expect(leftText(it0, NOW)).toBe('—');
      expect(leftTone(it0, NOW)).toBe('muted');
      expect(summarize([it0], NOW)).toEqual({ ok: 0, loggedOut: 0, soon: 0, risk: 0 });
      // 读不到登录态（null）时按普通条目显示
      expect(loginStatus(soc('bilibili', { socialLoggedIn: null, lastResult: 'ok' }), NOW).key).toBe('ok');
    });

    it('冷却中：「冷却中」并排到冷却结束，计入风控数；过期的冷却不算', () => {
      const it0 = soc('douyin', { socialLoggedIn: true, lastResult: 'ok', cooldownUntil: NOW + 30 * M, nextDueAt: NOW + 5 * M });
      expect(loginStatus(it0, NOW)).toMatchObject({ key: 'cooldown', label: '冷却中', tone: 'warn' });
      expect(nextInfo(it0, NOW).at).toBe(NOW + 30 * M);
      expect(listSub(it0, NOW, until)).toBe('站点冷却，30 分钟后恢复');
      expect(summarize([it0], NOW).risk).toBe(1);
      expect(loginStatus({ ...it0, cooldownUntil: NOW - M }, NOW).key).toBe('ok');
    });
  });

  describe('siteProfiles', () => {
    const soc = (platform: NonNullable<KeepLoginItem['platform']>, p: Partial<KeepLoginItem> = {}) =>
      item({ id: 'social_' + platform, source: 'social', platform, expectHost: `${platform}.com`, name: platform, siteLabel: platform, ...p });

    it('同 siteKey 跨账号按身份去重，忽略其他站点，默认身份在前', () => {
      const workOther = item({ id: 'w-other', profile: 'work', account: 'bob', lastResult: 'ok' });
      const workSame = item({ id: 'w-same', profile: 'work', account: 'alice', lastResult: 'ok' });
      const defOther = item({ id: 'd-other', profile: 'default', account: 'bob', lastResult: 'ok' });
      const cur = item({ id: 'd-cur', profile: 'default', account: 'ALICE', lastResult: 'ok' });
      const homeOut = item({ id: 'h-out', profile: 'home', account: 'bob', lastResult: 'logged_out' });
      const homeSameOut = item({ id: 'h-same', profile: 'home', account: 'alice', lastResult: 'logged_out' });
      const otherSite = item({ id: 'other-site', profile: 'extra', expectHost: 'github.com', lastResult: 'ok' });

      const res = siteProfiles(cur, [workOther, workSame, defOther, cur, homeOut, homeSameOut, otherSite], NOW);
      expect(res.loggedIn.map((i) => i.id)).toEqual(['d-cur', 'w-same']);
      expect(Array.from(res.byProfile.entries()).map(([k, v]) => [k, v.id])).toEqual([
        ['work', 'w-same'],
        ['default', 'd-cur'],
        ['home', 'h-same'],
      ]);
      expect(res.byProfile.has('extra')).toBe(false);
    });

    it('同身份下已登录优先于未登录（即使未登录是当前条目）', () => {
      const curOut = item({ id: 'cur', profile: 'default', account: 'alice', lastResult: 'logged_out' });
      const otherOk = item({ id: 'other', profile: 'default', account: 'bob', lastResult: 'ok' });
      const res = siteProfiles(curOut, [curOut, otherOk], NOW);
      expect(res.byProfile.get('default')?.id).toBe('other');
      expect(res.loggedIn.map((i) => i.id)).toEqual(['other']);
    });

    it('社交按当前 socialLoggedIn===true（优先于历史结果且可暂停），不混入同域名手动项', () => {
      const cur = soc('bilibili', { id: 'b-def', profile: 'default', socialLoggedIn: true, lastResult: 'logged_out' });
      const paused = soc('bilibili', { id: 'b-home', profile: 'home', enabled: false, socialLoggedIn: true, lastResult: 'risk', expiryKind: 'cookie', cookieExpiresAt: NOW - H });
      const out = soc('bilibili', { id: 'b-work', profile: 'Work', socialLoggedIn: false, lastResult: 'ok' });
      const unknown = soc('bilibili', { id: 'b-null', profile: 'guest', socialLoggedIn: null, lastResult: 'ok' });
      const manualSameHost = item({ id: 'm-bili', profile: 'manual', expectHost: 'bilibili.com', lastResult: 'ok' });

      const res = siteProfiles(cur, [paused, out, unknown, cur, manualSameHost], NOW);
      expect(res.loggedIn.map((i) => i.id)).toEqual(['b-def', 'b-home']);
      expect(Array.from(res.byProfile.keys())).toEqual(['home', 'Work', 'guest', 'default']);
      expect(res.byProfile.has('manual')).toBe(false);
    });

    it('手动条目按 lastResult ok 且未过期（可暂停），未检查/过期/失败不计入 loggedIn', () => {
      const okPaused = item({ id: 'paused', profile: 'default', enabled: false, lastResult: 'ok', expiryKind: 'cookie', cookieExpiresAt: NOW + H });
      const okSession = item({ id: 'sess', profile: 'sess', lastResult: 'ok', expiryKind: 'session', cookieExpiresAt: NOW - H });
      const expired = item({ id: 'exp', profile: 'exp', lastResult: 'ok', expiryKind: 'cookie', cookieExpiresAt: NOW });
      const unchecked = item({ id: 'unchk', profile: 'unchk' });
      const err = item({ id: 'err', profile: 'err', lastResult: 'error' });

      const res = siteProfiles(okPaused, [okSession, expired, unchecked, err, okPaused], NOW);
      expect(res.loggedIn.map((i) => i.id)).toEqual(['paused', 'sess']);
      expect(res.byProfile.size).toBe(5);
      expect(res.byProfile.get('exp')?.id).toBe('exp');
      expect(res.byProfile.get('unchk')?.id).toBe('unchk');
    });

    it('items 为空或不含当前条目时仍纳入 item', () => {
      const okItem = item({ id: 'solo-ok', profile: 'work', lastResult: 'ok' });
      expect(siteProfiles(okItem, [], NOW)).toEqual({
        loggedIn: [okItem],
        byProfile: new Map([['work', okItem]]),
      });

      const uncheckedItem = item({ id: 'solo-unchk', profile: 'default' });
      expect(siteProfiles(uncheckedItem, [], NOW)).toEqual({
        loggedIn: [],
        byProfile: new Map([['default', uncheckedItem]]),
      });
    });
  });
});
