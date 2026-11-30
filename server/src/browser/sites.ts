// 社交平台信息与登录态判断规则（内置浏览器与视频模块共用同一份定义）。

import type { VideoPlatform } from '@cosyee/shared';
import type { BrowserCookie } from './manager.js';

export type SocialPlatform = Exclude<VideoPlatform, 'generic'>;

export interface SocialSiteRule {
  platform: SocialPlatform;
  /** 中文展示名 */
  name: string;
  /** 平台首页（供内置浏览器打开登录或浏览） */
  home: string;
  /** 登录态 Cookie 归属根域名（含子域名匹配） */
  cookieDomain: string;
  /** 命中任一非空且未过期的 Cookie 即视为已登录 */
  loginCookies: readonly string[];
}

export const SOCIAL_SITES: readonly SocialSiteRule[] = [
  {
    platform: 'youtube',
    name: 'YouTube',
    home: 'https://www.youtube.com/',
    cookieDomain: 'youtube.com',
    loginCookies: ['SAPISID', '__Secure-3PAPISID', 'LOGIN_INFO'],
  },
  {
    platform: 'tiktok',
    name: 'TikTok',
    home: 'https://www.tiktok.com/',
    cookieDomain: 'tiktok.com',
    loginCookies: ['sessionid', 'sessionid_ss'],
  },
  {
    platform: 'douyin',
    name: '抖音',
    home: 'https://www.douyin.com/',
    cookieDomain: 'douyin.com',
    loginCookies: ['sessionid', 'sessionid_ss'],
  },
  {
    platform: 'xiaohongshu',
    name: '小红书',
    home: 'https://www.xiaohongshu.com/',
    cookieDomain: 'xiaohongshu.com',
    // 游客也会拿到 web_session，扫码 / 短信登录后才写入 id_token
    loginCookies: ['id_token'],
  },
  {
    platform: 'bilibili',
    name: 'B站',
    home: 'https://www.bilibili.com/',
    cookieDomain: 'bilibili.com',
    loginCookies: ['SESSDATA'],
  },
];

export const SOCIAL_PLATFORMS: readonly SocialPlatform[] = SOCIAL_SITES.map((s) => s.platform);

export const SOCIAL_SITE_BY_PLATFORM: Record<SocialPlatform, SocialSiteRule> = Object.fromEntries(
  SOCIAL_SITES.map((s) => [s.platform, s]),
) as Record<SocialPlatform, SocialSiteRule>;

export function isSocialPlatform(value: unknown): value is SocialPlatform {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(SOCIAL_SITE_BY_PLATFORM, value);
}

/** 平台登录态的 Cookie 标记（拿不准的平台如 generic 不在此表） */
export const LOGIN_COOKIE: Partial<Record<VideoPlatform, { domain: string; names: readonly string[] }>> =
  Object.fromEntries(SOCIAL_SITES.map((s) => [s.platform, { domain: s.cookieDomain, names: s.loginCookies }]));

/** 根据浏览器 Cookie 判断某平台是否已登录；无规则的平台（如 generic）返回 null */
export function loggedInFrom(
  cookies: readonly Pick<BrowserCookie, 'domain' | 'name' | 'value' | 'expires'>[],
  p: VideoPlatform,
): boolean | null {
  const rule = LOGIN_COOKIE[p];
  if (!rule) return null;
  const now = Date.now() / 1000;
  return cookies.some((c) => {
    const d = c.domain.replace(/^\./, '').toLowerCase();
    return (
      (d === rule.domain || d.endsWith(`.${rule.domain}`)) &&
      rule.names.includes(c.name) &&
      !!c.value &&
      (c.expires <= 0 || c.expires > now)
    );
  });
}
