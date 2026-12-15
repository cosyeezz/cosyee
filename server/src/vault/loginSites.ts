// 站点标识规范化与受保护内部条目常量（供 db / routes / loginStore 共用）

export const INTERNAL_ITEM_PREFIX = '__internal:';
export const INTERNAL_TYPE_KEY = '__internal';
export const LOGIN_BIND_UI_PREFIX = 'loginBind.';
export const LOGIN_LOCAL_KEY = 'loginRows';

/** 显式配置的站点主机别名表（第三方登录入口与同母域不同产品不自动合并） */
const SITE_HOST_ALIASES: Readonly<Record<string, string>> = {
  'accounts.google.com': 'google',
  'myaccount.google.com': 'google',
  'bilibili.com': 'bilibili.com',
  'www.bilibili.com': 'bilibili.com',
  'passport.bilibili.com': 'bilibili.com',
  'member.bilibili.com': 'bilibili.com',
  'space.bilibili.com': 'bilibili.com',
  'x.com': 'x.com',
  'www.x.com': 'x.com',
  'twitter.com': 'x.com',
  'www.twitter.com': 'x.com',
  'chatgpt.com': 'chatgpt.com',
  'www.chatgpt.com': 'chatgpt.com',
  'chat.openai.com': 'chatgpt.com',
  'linux.do': 'linux.do',
  'www.linux.do': 'linux.do',
  'github.com': 'github.com',
  'www.github.com': 'github.com',
  'xiaohongshu.com': 'xiaohongshu.com',
  'www.xiaohongshu.com': 'xiaohongshu.com',
  'creator.xiaohongshu.com': 'xiaohongshu.com',
  'zhihu.com': 'zhihu.com',
  'www.zhihu.com': 'zhihu.com',
  'weibo.com': 'weibo.com',
  'www.weibo.com': 'weibo.com',
  'passport.weibo.com': 'weibo.com',
  'douyin.com': 'douyin.com',
  'www.douyin.com': 'douyin.com',
  'creator.douyin.com': 'douyin.com',
  'youtube.com': 'youtube.com',
  'www.youtube.com': 'youtube.com',
  'studio.youtube.com': 'youtube.com',
};

export function isInternalVaultItemId(id: string): boolean {
  return id.startsWith(INTERNAL_ITEM_PREFIX);
}

export function isInternalVaultItem(item: {
  id: string;
  t?: Record<string, [0 | 1, string] | undefined>;
  types?: readonly string[];
}): boolean {
  if (isInternalVaultItemId(item.id)) return true;
  if (item.types?.includes(INTERNAL_TYPE_KEY)) return true;
  if (item.t?.[INTERNAL_TYPE_KEY]?.[0] === 1) return true;
  return false;
}

/** 将网址规范化为稳定站点 ID；未知网站按规范化主机独立建站 */
export function normalizeSiteId(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  let hostname = '';
  try {
    const parsed = /^https?:\/\//i.test(trimmed) ? new URL(trimmed) : new URL(`https://${trimmed}`);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return '';
  }
  if (!hostname) return '';
  if (Object.prototype.hasOwnProperty.call(SITE_HOST_ALIASES, hostname)) {
    return SITE_HOST_ALIASES[hostname]!;
  }
  return hostname.startsWith('www.') ? hostname.slice(4) : hostname;
}

/** 从字符串或字符串数组中提取首个合法 http(s) URL */
export function pickFirstHttpUrl(raw: unknown): string {
  const list = Array.isArray(raw) ? raw : [raw];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || !/^https?:\/\//i.test(trimmed)) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return trimmed;
      }
    } catch {
      // 忽略非法 URL
    }
  }
  return '';
}
