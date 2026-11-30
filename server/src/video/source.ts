// 视频来源解析、域名白名单、单视频校验、短链展开与缓存键计算。

import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { VideoPlatform } from '@cosyee/shared';
import { SOCIAL_SITE_BY_PLATFORM } from '../browser/sites.js';
import { VideoFailure } from './api.js';

export type Platform = VideoPlatform;

export const ALL_PLATFORMS: readonly Platform[] = [
  'youtube',
  'tiktok',
  'douyin',
  'xiaohongshu',
  'bilibili',
  'generic',
];

/** 各平台登录首页（供内置浏览器打开登录，从 browser/sites.ts 派生） */
export const PLATFORM_HOME: Record<Platform, string> = {
  youtube: SOCIAL_SITE_BY_PLATFORM.youtube.home,
  tiktok: SOCIAL_SITE_BY_PLATFORM.tiktok.home,
  douyin: SOCIAL_SITE_BY_PLATFORM.douyin.home,
  xiaohongshu: SOCIAL_SITE_BY_PLATFORM.xiaohongshu.home,
  bilibili: SOCIAL_SITE_BY_PLATFORM.bilibili.home,
  generic: '',
};

export type ParsedSource =
  | { kind: 'file'; path: string }
  | { kind: 'url'; platform: Platform; url: string; id?: string };

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v']);

/** 允许的平台域名白名单（含子域名匹配） */
const WHITELIST_DOMAINS: Array<{ domain: string; platform: Platform }> = [
  { domain: 'youtube.com', platform: 'youtube' },
  { domain: 'youtu.be', platform: 'youtube' },
  { domain: 'tiktok.com', platform: 'tiktok' },
  { domain: 'douyin.com', platform: 'douyin' },
  { domain: 'v.douyin.com', platform: 'douyin' },
  { domain: 'iesdouyin.com', platform: 'douyin' },
  { domain: 'bilibili.com', platform: 'bilibili' },
  { domain: 'b23.tv', platform: 'bilibili' },
  { domain: 'xiaohongshu.com', platform: 'xiaohongshu' },
  { domain: 'xhslink.com', platform: 'xiaohongshu' },
];

const TWO_LEVEL_TLDS = new Set([
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn',
  'com.hk', 'com.tw', 'co.uk', 'org.uk', 'co.jp', 'ne.jp', 'com.au', 'co.kr',
]);

function hostMatches(host: string, domain: string): boolean {
  const h = host.toLowerCase();
  const d = domain.toLowerCase();
  return h === d || h.endsWith('.' + d);
}

function matchWhitelistPlatform(host: string): Platform | null {
  for (const entry of WHITELIST_DOMAINS) {
    if (hostMatches(host, entry.domain)) return entry.platform;
  }
  return null;
}

/** 从分享文案中提取第一个 http(s) 链接，去掉尾部中文标点与包裹符号 */
export function extractUrl(shareText: string): string | null {
  if (!shareText) return null;
  const match = shareText.match(/https?:\/\/[^\s<>"'`\u3000-\u303F\uFF00-\uFFEF\u2000-\u206F]+/i);
  if (!match) return null;
  let raw = match[0];
  // 去掉尾部常见英文标点与不配对的右括号
  while (raw.length > 0) {
    const last = raw[raw.length - 1];
    if (/[.,;:!?'"\]}>]/.test(last)) {
      raw = raw.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const opens = (raw.match(/\(/g) ?? []).length;
      const closes = (raw.match(/\)/g) ?? []).length;
      if (closes > opens) {
        raw = raw.slice(0, -1);
        continue;
      }
    }
    break;
  }
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.href;
  } catch {
    return null;
  }
}

function stripOuterQuotes(s: string): string {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function tryParseLocalPath(input: string): string | null {
  const trimmed = stripOuterQuotes(input);
  if (!trimmed) return null;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  // Windows 绝对路径（C:\... 或 C:/...）、UNC 路径（\\server\...）、POSIX 绝对路径（/...）
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('/')) {
    return trimmed;
  }
  return null;
}

function assertSingleYoutube(u: URL): { url: string; id: string } {
  const host = u.hostname.toLowerCase();
  const pathname = u.pathname.replace(/\/+$/, '') || '/';

  // 拒绝频道直播页、根直播页、搜索页、播放列表页
  if (
    pathname === '/' ||
    pathname === '/live' ||
    pathname === '/results' ||
    pathname === '/playlist' ||
    pathname.endsWith('/live') ||
    pathname.startsWith('/feed') ||
    pathname.startsWith('/channel/') ||
    pathname.startsWith('/c/') ||
    pathname.startsWith('/user/') ||
    pathname.startsWith('/@')
  ) {
    throw new VideoFailure('UNSUPPORTED_URL', '仅支持单个 YouTube 视频链接，不支持主页、频道、搜索、播放列表或直播页');
  }

  let id: string | null = null;
  if (hostMatches(host, 'youtu.be')) {
    const seg = pathname.slice(1).split('/')[0];
    if (seg && /^[0-9A-Za-z_-]{6,}$/.test(seg)) id = seg;
  } else if (pathname === '/watch') {
    const v = u.searchParams.get('v')?.trim();
    if (!v) {
      throw new VideoFailure('UNSUPPORTED_URL', '仅支持单个 YouTube 视频链接，不支持纯播放列表链接');
    }
    id = v;
  } else {
    const m = pathname.match(/^\/(?:shorts|embed)\/([0-9A-Za-z_-]{6,})/);
    if (m) id = m[1];
  }

  if (!id) {
    throw new VideoFailure('UNSUPPORTED_URL', '无法从该 YouTube 链接识别单条视频');
  }
  return { url: `https://www.youtube.com/watch?v=${id}`, id };
}

function assertSingleBilibili(u: URL): { url: string; id?: string } {
  const host = u.hostname.toLowerCase();
  const pathname = u.pathname.replace(/\/+$/, '') || '/';

  if (hostMatches(host, 'live.bilibili.com')) {
    throw new VideoFailure('UNSUPPORTED_URL', '不支持B站直播链接，请提供单个视频链接');
  }
  if (hostMatches(host, 'space.bilibili.com') || hostMatches(host, 'search.bilibili.com')) {
    throw new VideoFailure('UNSUPPORTED_URL', '不支持B站主页或搜索链接，请提供单个视频链接');
  }

  // b23.tv 短链：需由 resolveShortLink 展开后再解析
  if (hostMatches(host, 'b23.tv')) {
    if (pathname === '/') {
      throw new VideoFailure('UNSUPPORTED_URL', '无效的B站短链');
    }
    return { url: u.href };
  }

  const m = pathname.match(/^\/video\/(BV[0-9A-Za-z]+|av\d+)/i);
  if (!m) {
    throw new VideoFailure('UNSUPPORTED_URL', '仅支持单个B站视频链接（BV/av），不支持主页、合集、搜索或直播');
  }

  const rawId = m[1];
  const vid = rawId.toLowerCase().startsWith('av') ? rawId.toLowerCase() : `BV${rawId.slice(2)}`;
  const pRaw = u.searchParams.get('p');
  const pNum = pRaw && /^\d+$/.test(pRaw) ? Number(pRaw) : 1;
  const id = pNum > 1 ? `${vid}_p${pNum}` : vid;
  const url = pNum > 1
    ? `https://www.bilibili.com/video/${vid}?p=${pNum}`
    : `https://www.bilibili.com/video/${vid}`;
  return { url, id };
}

function assertSingleDouyin(u: URL): { url: string; id?: string } {
  const host = u.hostname.toLowerCase();
  const pathname = u.pathname.replace(/\/+$/, '') || '/';

  if (hostMatches(host, 'live.douyin.com')) {
    throw new VideoFailure('UNSUPPORTED_URL', '不支持抖音直播链接，请提供单条视频或图集链接');
  }

  if (hostMatches(host, 'v.douyin.com')) {
    if (pathname === '/') {
      throw new VideoFailure('UNSUPPORTED_URL', '无效的抖音短链');
    }
    return { url: u.href };
  }

  // modal_id 场景（如推荐页/搜索页点开单条视频的链接）
  const modalId = u.searchParams.get('modal_id')?.trim();
  if (modalId && /^\d{6,}$/.test(modalId)) {
    return { url: `https://www.douyin.com/video/${modalId}`, id: modalId };
  }

  const noteMatch = pathname.match(/^\/(?:share\/)?note\/(\d{6,})/);
  if (noteMatch) {
    return { url: `https://www.douyin.com/note/${noteMatch[1]}`, id: noteMatch[1] };
  }

  const videoMatch = pathname.match(/^\/(?:share\/)?video\/(\d{6,})/);
  if (videoMatch) {
    return { url: `https://www.douyin.com/video/${videoMatch[1]}`, id: videoMatch[1] };
  }

  throw new VideoFailure('UNSUPPORTED_URL', '仅支持单条抖音视频或图集链接，不支持主页、合集、搜索或直播');
}

function assertSingleXiaohongshu(u: URL): { url: string; id?: string } {
  const host = u.hostname.toLowerCase();
  const pathname = u.pathname.replace(/\/+$/, '') || '/';

  if (hostMatches(host, 'xhslink.com')) {
    if (pathname === '/') {
      throw new VideoFailure('UNSUPPORTED_URL', '无效的小红书短链');
    }
    return { url: u.href };
  }

  // /explore/<id>、/discovery/item/<id>、/user/profile/<uid>/<id>
  const m =
    pathname.match(/^\/explore\/([0-9a-zA-Z]{16,})/) ??
    pathname.match(/^\/discovery\/item\/([0-9a-zA-Z]{16,})/) ??
    pathname.match(/^\/user\/profile\/[^/]+\/([0-9a-zA-Z]{16,})/);

  if (!m) {
    throw new VideoFailure('UNSUPPORTED_URL', '仅支持单条小红书笔记链接，不支持主页、专辑或搜索页');
  }

  // 保留 xsec_token 等查询参数
  return { url: u.href, id: m[1] };
}

function assertSingleTiktok(u: URL): { url: string; id?: string } {
  const host = u.hostname.toLowerCase();
  const pathname = u.pathname.replace(/\/+$/, '') || '/';

  if (hostMatches(host, 'vm.tiktok.com') || hostMatches(host, 'vt.tiktok.com')) {
    if (pathname === '/') {
      throw new VideoFailure('UNSUPPORTED_URL', '无效的 TikTok 短链');
    }
    return { url: u.href };
  }

  if (pathname === '/' || pathname === '/live' || pathname.endsWith('/live') || pathname.startsWith('/search')) {
    throw new VideoFailure('UNSUPPORTED_URL', '仅支持单条 TikTok 视频链接，不支持主页、搜索或直播');
  }

  const m =
    pathname.match(/^\/@[^/]+\/(?:video|photo)\/(\d{6,})/) ??
    pathname.match(/^\/v\/(\d{6,})\.html$/);
  if (m) {
    return { url: u.href, id: m[1] };
  }

  if (/^\/t\/[0-9A-Za-z]+/.test(pathname)) {
    return { url: u.href };
  }

  throw new VideoFailure('UNSUPPORTED_URL', '仅支持单条 TikTok 视频链接，不支持用户主页、合集或搜索页');
}

/** 解析用户输入（本地视频路径、链接或分享文案） */
export function parseSource(input: string): ParsedSource {
  const raw = input.trim();
  if (!raw) {
    throw new VideoFailure('UNSUPPORTED_URL', '请提供本地视频路径或视频链接');
  }

  const localPath = tryParseLocalPath(raw);
  if (localPath) {
    const ext = path.extname(localPath).toLowerCase();
    if (!VIDEO_EXTS.has(ext)) {
      throw new VideoFailure('UNSUPPORTED_URL', `不支持的视频文件格式（${ext || '无扩展名'}），仅支持 mp4/mov/mkv/webm/avi/m4v`);
    }
    return { kind: 'file', path: localPath };
  }

  const extracted = extractUrl(raw);
  if (!extracted) {
    throw new VideoFailure('UNSUPPORTED_URL', '未识别到有效的本地视频路径或网页链接');
  }

  let u: URL;
  try {
    u = new URL(extracted);
  } catch {
    throw new VideoFailure('UNSUPPORTED_URL', '链接格式无效');
  }

  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new VideoFailure('UNSUPPORTED_URL', '仅支持 http 或 https 链接');
  }

  const platform = matchWhitelistPlatform(u.hostname) ?? 'generic';
  switch (platform) {
    case 'youtube': {
      const r = assertSingleYoutube(u);
      return { kind: 'url', platform, url: r.url, id: r.id };
    }
    case 'bilibili': {
      const r = assertSingleBilibili(u);
      return { kind: 'url', platform, url: r.url, ...(r.id ? { id: r.id } : {}) };
    }
    case 'douyin': {
      const r = assertSingleDouyin(u);
      return { kind: 'url', platform, url: r.url, ...(r.id ? { id: r.id } : {}) };
    }
    case 'xiaohongshu': {
      const r = assertSingleXiaohongshu(u);
      return { kind: 'url', platform, url: r.url, ...(r.id ? { id: r.id } : {}) };
    }
    case 'tiktok': {
      const r = assertSingleTiktok(u);
      return { kind: 'url', platform, url: r.url, ...(r.id ? { id: r.id } : {}) };
    }
    case 'generic':
      return { kind: 'url', platform: 'generic', url: u.href };
  }
}

/** 是否需要交给内置浏览器跟随跳转（小红书短链） */
export function needsBrowserFollow(url: string): boolean {
  try {
    const u = new URL(url);
    return hostMatches(u.hostname, 'xhslink.com');
  } catch {
    return false;
  }
}

/** 是否为 Node 直接展开的短链（b23.tv、v.douyin.com） */
export function isShortLink(url: string): boolean {
  try {
    const u = new URL(url);
    return hostMatches(u.hostname, 'b23.tv') || hostMatches(u.hostname, 'v.douyin.com');
  } catch {
    return false;
  }
}

/** 展开 b23.tv / v.douyin.com 等平台短链：manual redirect，最多 5 跳，循环检测，每跳必须在白名单内 */
export async function resolveShortLink(
  url: string,
  ua: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const MAX_HOPS = 5;
  const visited = new Set<string>();
  let current = url;

  const assertWhitelisted = (target: string) => {
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      throw new VideoFailure('UNSUPPORTED_URL', '短链跳转目标格式无效');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new VideoFailure('UNSUPPORTED_URL', '短链跳转目标协议不受支持');
    }
    if (!matchWhitelistPlatform(parsed.hostname)) {
      throw new VideoFailure('UNSUPPORTED_URL', `短链跳转目标不在支持的平台白名单内（${parsed.hostname}）`);
    }
  };

  assertWhitelisted(current);
  visited.add(current);

  for (let hop = 0; hop < MAX_HOPS; hop++) {
    if (signal?.aborted) {
      throw new VideoFailure('CANCELLED', '操作已取消');
    }
    let res: Response;
    try {
      res = await fetchImpl(current, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'user-agent': ua },
        signal,
      });
    } catch (e) {
      if (signal?.aborted) throw new VideoFailure('CANCELLED', '操作已取消');
      throw e;
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return current;
      const next = new URL(loc, current).href;
      assertWhitelisted(next);
      if (visited.has(next)) {
        throw new VideoFailure('UNSUPPORTED_URL', '短链存在循环跳转');
      }
      visited.add(next);
      current = next;
      continue;
    }

    return current;
  }

  // 已跳满 5 次，再检查是否仍要跳转：如果最后一次已拿到 3xx 才到达这里，说明第 5 跳后还要继续跳
  if (signal?.aborted) {
    throw new VideoFailure('CANCELLED', '操作已取消');
  }
  const finalRes = await fetchImpl(current, {
    method: 'GET',
    redirect: 'manual',
    headers: { 'user-agent': ua },
    signal,
  });
  if (finalRes.status >= 300 && finalRes.status < 400 && finalRes.headers.get('location')) {
    throw new VideoFailure('UNSUPPORTED_URL', '短链跳转次数超过上限（最多 5 跳）');
  }
  return current;
}

/** 是否为国内平台（需强制直连） */
export function isDomestic(p: Platform): boolean {
  return p === 'douyin' || p === 'xiaohongshu' || p === 'bilibili';
}

function sha1(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

function normalizeUrlForCache(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.hash = '';
    const entries = Array.from(u.searchParams.entries()).sort(([a], [b]) => a.localeCompare(b));
    u.search = '';
    for (const [k, v] of entries) u.searchParams.append(k, v);
    return u.href;
  } catch {
    return rawUrl;
  }
}

/** 计算视频缓存键：本地文件用 file:<sha1>，链接有 id 用 platform:id，否则用规范化链接 sha1 */
export function cacheKey(src: ParsedSource): string {
  if (src.kind === 'file') {
    return `file:${sha1(path.resolve(src.path))}`;
  }
  if (src.id) {
    return `${src.platform}:${src.id}`;
  }
  return `${src.platform}:${sha1(normalizeUrlForCache(src.url))}`;
}

function extractRegistrableDomain(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  // IP 地址或单段主机名（如 localhost）直接返回
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':') || !host.includes('.')) {
    return host;
  }
  const parts = host.split('.');
  if (parts.length <= 2) return host;
  const lastTwo = parts.slice(-2).join('.');
  if (TWO_LEVEL_TLDS.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

/** 返回该平台需要导出的 cookie 域名列表 */
export function cookieDomains(p: Platform, url?: string): string[] {
  switch (p) {
    case 'bilibili':
      return ['bilibili.com'];
    case 'youtube':
      return ['youtube.com', 'google.com'];
    case 'douyin':
      return ['douyin.com'];
    case 'xiaohongshu':
      return ['xiaohongshu.com'];
    case 'tiktok':
      return ['tiktok.com'];
    case 'generic': {
      if (!url) return [];
      try {
        const u = new URL(url);
        return [extractRegistrableDomain(u.hostname)];
      } catch {
        return [];
      }
    }
  }
}
