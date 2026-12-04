import { describe, expect, it } from 'vitest';
import type { BrowserCookie } from './manager.js';
import {
  LOGIN_COOKIE,
  VIDEO_SITES,
  SOCIAL_PLATFORMS,
  SOCIAL_SITES,
  SOCIAL_SITE_BY_PLATFORM,
  isSocialPlatform,
  loggedInFrom,
} from './sites.js';
import { PLATFORM_HOME } from '../video/source.js';

const cookie = (domain: string, name: string, value = 'v', expires = -1): BrowserCookie => ({
  name,
  value,
  domain,
  path: '/',
  expires,
  httpOnly: true,
  secure: true,
});

describe('browser/sites 社交平台规则', () => {
  it('覆盖 8 个社交站点，且与 video/source.ts 的 PLATFORM_HOME 保持同源', () => {
    expect(SOCIAL_PLATFORMS).toEqual(['bilibili', 'douyin', 'xiaohongshu', 'youtube', 'tiktok', 'x', 'linuxdo', 'wechat-mp']);
    expect(SOCIAL_SITES).toHaveLength(8);
    expect(VIDEO_SITES.map((s) => s.platform)).toEqual(['bilibili', 'douyin', 'xiaohongshu', 'youtube', 'tiktok']);
    for (const s of SOCIAL_SITES) {
      expect(s.name.length).toBeGreaterThan(0);
      expect(s.home).toMatch(/^https:\/\//);
      expect(s.cookieDomain.length).toBeGreaterThan(0);
      expect(SOCIAL_SITE_BY_PLATFORM[s.platform]).toBe(s);
      if (s.login === 'cookie') {
        expect(s.loginCookies.length).toBeGreaterThan(0);
        expect(LOGIN_COOKIE[s.platform as keyof typeof LOGIN_COOKIE]).toEqual({ domain: s.cookieDomain, names: s.loginCookies });
      } else {
        expect(s.loginCookies).toEqual([]);
        expect(LOGIN_COOKIE[s.platform as keyof typeof LOGIN_COOKIE]).toBeUndefined();
      }
      if (s.category === 'video') expect(PLATFORM_HOME[s.platform as keyof typeof PLATFORM_HOME]).toBe(s.home);
    }
    expect(PLATFORM_HOME.generic).toBe('');
    expect(LOGIN_COOKIE.generic).toBeUndefined();
  });

  it('isSocialPlatform 仅接受 8 个社交站点', () => {
    for (const p of SOCIAL_PLATFORMS) expect(isSocialPlatform(p)).toBe(true);
    for (const bad of ['generic', '', 'wechat', 'toString', '__proto__', null, undefined, 123]) {
      expect(isSocialPlatform(bad)).toBe(false);
    }
  });

  it('loggedInFrom 准确判断各平台登录态与边界情况', () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    // B站：SESSDATA（含子域名、大小写不敏感、session cookie 和未过期 cookie）
    expect(loggedInFrom([cookie('.bilibili.com', 'SESSDATA')], 'bilibili')).toBe(true);
    expect(loggedInFrom([cookie('WWW.BILIBILI.COM', 'SESSDATA', 'ok', future)], 'bilibili')).toBe(true);
    expect(loggedInFrom([cookie('evil-bilibili.com', 'SESSDATA')], 'bilibili')).toBe(false);
    expect(loggedInFrom([cookie('.bilibili.com', 'SESSDATA', '')], 'bilibili')).toBe(false);
    expect(loggedInFrom([cookie('.bilibili.com', 'SESSDATA', 'v', 1)], 'bilibili')).toBe(false);
    expect(loggedInFrom([cookie('.bilibili.com', 'buvid3')], 'bilibili')).toBe(false);

    // YouTube / TikTok / 抖音
    expect(loggedInFrom([cookie('.youtube.com', 'SAPISID')], 'youtube')).toBe(true);
    expect(loggedInFrom([cookie('.youtube.com', '__Secure-3PAPISID')], 'youtube')).toBe(true);
    expect(loggedInFrom([cookie('.tiktok.com', 'sessionid_ss')], 'tiktok')).toBe(true);
    expect(loggedInFrom([cookie('.douyin.com', 'sessionid')], 'douyin')).toBe(true);

    // 小红书：游客 web_session 不算登录，id_token 才算
    expect(loggedInFrom([cookie('.xiaohongshu.com', 'web_session')], 'xiaohongshu')).toBe(false);
    expect(loggedInFrom([cookie('.xiaohongshu.com', 'web_session'), cookie('.xiaohongshu.com', 'id_token')], 'xiaohongshu')).toBe(true);

    // generic 无规则返回 null
    expect(loggedInFrom([cookie('.example.com', 'sid')], 'generic')).toBeNull();

    // 新站点：X 用 auth_token，linux.do 用 _t（游客的 _forum_session 不算）
    expect(loggedInFrom([cookie('.x.com', 'auth_token')], 'x')).toBe(true);
    expect(loggedInFrom([cookie('.x.com', 'ct0')], 'x')).toBe(false);
    expect(loggedInFrom([cookie('linux.do', '_t')], 'linuxdo')).toBe(true);
    expect(loggedInFrom([cookie('linux.do', '_forum_session')], 'linuxdo')).toBe(false);
    // 免登录站点恒为 null
    expect(loggedInFrom([cookie('.weixin.qq.com', 'sid')], 'wechat-mp')).toBeNull();
  });
});
