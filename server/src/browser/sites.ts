// 社交平台信息与登录态判断规则（内置浏览器与视频模块共用同一份定义）。

import type { SocialPlatform, VideoPlatform } from '@cosyee/shared';
import type { BrowserCookie } from './manager.js';

export type { SocialPlatform };

export interface SocialSiteRule {
  platform: SocialPlatform;
  /** 中文展示名 */
  name: string;
  /** 平台首页（供内置浏览器打开登录或浏览） */
  home: string;
  /** video：支持视频解析（计每日用量）；community：社区与资讯站点 */
  category: 'video' | 'community';
  /** cookie：靠登录 Cookie 判断；none：免登录（登录态恒为 null） */
  login: 'cookie' | 'none';
  /** 登录态 Cookie 归属根域名（含子域名匹配） */
  cookieDomain: string;
  /** 命中任一非空且未过期的 Cookie 即视为已登录；login 为 none 时为空 */
  loginCookies: readonly string[];
}

/** 顺序即面板展示顺序 */
export const SOCIAL_SITES: readonly SocialSiteRule[] = [
  {
    platform: 'bilibili',
    name: 'B站',
    home: 'https://www.bilibili.com/',
    category: 'video',
    login: 'cookie',
    cookieDomain: 'bilibili.com',
    loginCookies: ['SESSDATA'],
  },
  {
    platform: 'douyin',
    name: '抖音',
    home: 'https://www.douyin.com/',
    category: 'video',
    login: 'cookie',
    cookieDomain: 'douyin.com',
    loginCookies: ['sessionid', 'sessionid_ss'],
  },
  {
    platform: 'xiaohongshu',
    name: '小红书',
    home: 'https://www.xiaohongshu.com/',
    category: 'video',
    login: 'cookie',
    cookieDomain: 'xiaohongshu.com',
    // 游客也会拿到 web_session，扫码 / 短信登录后才写入 id_token
    loginCookies: ['id_token'],
  },
  {
    platform: 'youtube',
    name: 'YouTube',
    home: 'https://www.youtube.com/',
    category: 'video',
    login: 'cookie',
    cookieDomain: 'youtube.com',
    loginCookies: ['SAPISID', '__Secure-3PAPISID', 'LOGIN_INFO'],
  },
  {
    platform: 'tiktok',
    name: 'TikTok',
    home: 'https://www.tiktok.com/',
    category: 'video',
    login: 'cookie',
    cookieDomain: 'tiktok.com',
    loginCookies: ['sessionid', 'sessionid_ss'],
  },
  {
    platform: 'x',
    name: 'X',
    home: 'https://x.com/',
    category: 'community',
    login: 'cookie',
    cookieDomain: 'x.com',
    loginCookies: ['auth_token'],
  },
  {
    platform: 'linuxdo',
    name: 'linux.do',
    home: 'https://linux.do/',
    category: 'community',
    login: 'cookie',
    cookieDomain: 'linux.do',
    // 游客也有 _forum_session，登录后才有 _t
    loginCookies: ['_t'],
  },
  {
    platform: 'wechat-mp',
    name: '微信公众号',
    home: 'https://mp.weixin.qq.com/',
    category: 'community',
    login: 'none',
    cookieDomain: 'weixin.qq.com',
    loginCookies: [],
  },
];

/** 视频站点（计每日用量、参与视频解析） */
export const VIDEO_SITES: readonly SocialSiteRule[] = SOCIAL_SITES.filter((s) => s.category === 'video');

export const SOCIAL_PLATFORMS: readonly SocialPlatform[] = SOCIAL_SITES.map((s) => s.platform);

export const SOCIAL_SITE_BY_PLATFORM: Record<SocialPlatform, SocialSiteRule> = Object.fromEntries(
  SOCIAL_SITES.map((s) => [s.platform, s]),
) as Record<SocialPlatform, SocialSiteRule>;

export function isSocialPlatform(value: unknown): value is SocialPlatform {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(SOCIAL_SITE_BY_PLATFORM, value);
}

/** 平台登录态的 Cookie 标记（拿不准的平台如 generic 不在此表） */
export const LOGIN_COOKIE: Partial<Record<VideoPlatform, { domain: string; names: readonly string[] }>> =
  Object.fromEntries(
    SOCIAL_SITES.filter((s) => s.login === 'cookie').map((s) => [s.platform, { domain: s.cookieDomain, names: s.loginCookies }]),
  );

/** 根据浏览器 Cookie 判断某平台是否已登录；免登录站点与无规则的平台（如 generic）返回 null */
export function loggedInFrom(
  cookies: readonly Pick<BrowserCookie, 'domain' | 'name' | 'value' | 'expires'>[],
  p: VideoPlatform | SocialPlatform,
): boolean | null {
  const rule = (LOGIN_COOKIE as Partial<Record<string, { domain: string; names: readonly string[] }>>)[p];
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
