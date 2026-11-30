// 内置浏览器后台标签获取（抖音 / 小红书）：和用户手动打开一样打开一次页面，被动读取页面自己拿到的数据；媒体文件再用同一身份直接下载。
import fs from 'node:fs';
import path from 'node:path';
import { withBackgroundTab, type BackgroundTab } from '../../browser/cdpTab.js';
import { VideoFailure } from '../api.js';
import { cookieHeader, filterCookies } from '../cookies.js';
import { downloadMedia } from '../media.js';
import { detectRisk } from '../risk.js';
import type { Platform } from '../source.js';
import type { FetchContext } from './types.js';

/** 图文笔记最多下载的图片数 */
export const MAX_IMAGES = 30;

/** 打开页面的整体超时 */
const PAGE_TIMEOUT_MS = 60_000;

export interface PageSnapshot {
  url: string;
  title: string;
  /** 页面正文前若干字（风控 / 登录判断用） */
  text: string;
}

/** 开后台标签读页面；浏览器正处于「窗口登录」时不打扰用户 */
export async function openPage<T>(ctx: FetchContext, fn: (tab: BackgroundTab) => Promise<T>): Promise<T> {
  if (ctx.browserBusy()) {
    throw new VideoFailure('BROWSER_BUSY', '内置浏览器正在窗口里使用中', '关闭内置浏览器的登录窗口后再试');
  }
  ctx.report('opening', null, '打开页面');
  const cdp = await ctx.cdpUrl().catch((e: unknown) => {
    throw new VideoFailure('BROWSER_BUSY', `内置浏览器没有就绪：${e instanceof Error ? e.message : String(e)}`, '在内置浏览器面板确认浏览器能正常打开后再试');
  });
  try {
    return await withBackgroundTab(cdp, ctx.url, fn, { signal: ctx.signal, timeoutMs: PAGE_TIMEOUT_MS });
  } catch (e) {
    if (e instanceof VideoFailure) throw e;
    if (ctx.signal.aborted) throw new VideoFailure('CANCELLED', '操作已取消');
    const msg = e instanceof Error ? e.message : String(e);
    if (/超时|timeout/i.test(msg)) throw new VideoFailure('NETWORK', '页面打开超时', '检查网络后再试');
    throw new VideoFailure('INTERNAL', `读取页面失败：${msg}`);
  }
}

export async function snapshot(tab: BackgroundTab): Promise<PageSnapshot> {
  const r = await tab.evaluate<{ title: string; text: string }>(
    `({ title: document.title || '', text: (document.body && document.body.innerText || '').slice(0, 3000) })`,
  ).catch(() => ({ title: '', text: '' }));
  return { url: await tab.url().catch(() => ''), title: r.title, text: r.text };
}

/** 页面级风控判断：验证码页 / 风控状态码 / 安全限制文案 */
export function assertNoRisk(platform: Platform, page: PageSnapshot, status: number | null): void {
  const risk = detectRisk({
    platform,
    url: page.url,
    ...(status !== null ? { status } : {}),
    body: `<title>${page.title}</title>\n${page.text}`,
  });
  if (risk) throw new VideoFailure('SECURITY_BLOCK', risk, '在内置浏览器手动打开这个网站，确认能正常浏览后再试');
}

/** 媒体请求头：同一 UA + 平台 Referer + 该域名 cookies */
export async function mediaHeaders(ctx: FetchContext, referer: string, mediaUrl: string, domains: string[]): Promise<Record<string, string>> {
  const all = await ctx.cookies().catch(() => []);
  const cookie = cookieHeader(filterCookies(all, domains), mediaUrl);
  return {
    'user-agent': ctx.ua,
    referer,
    ...(cookie ? { cookie } : {}),
  };
}

function statusOf(e: unknown): number | undefined {
  return e && typeof e === 'object' && 'status' in e && typeof (e as { status: unknown }).status === 'number'
    ? (e as { status: number }).status
    : undefined;
}

/** 按顺序试候选地址（同一视频的不同 CDN），任一成功即可；全部失败报网络错误（CDN 403 不算风控） */
export async function downloadFirst(
  ctx: FetchContext,
  urls: string[],
  dest: string,
  headers: (url: string) => Promise<Record<string, string>>,
): Promise<void> {
  let last: unknown = null;
  for (const u of urls.slice(0, 3)) {
    if (ctx.signal.aborted) throw new VideoFailure('CANCELLED', '操作已取消');
    try {
      await downloadMedia(u, dest, {
        headers: await headers(u),
        signal: ctx.signal,
        onProgress: (got, total) => ctx.report('downloading', total ? (got / total) * 100 : null),
      });
      return;
    } catch (e) {
      if (ctx.signal.aborted) throw new VideoFailure('CANCELLED', '操作已取消');
      last = e;
    }
  }
  const st = statusOf(last);
  throw new VideoFailure('NETWORK', `视频文件下载失败${st ? `（HTTP ${st}）` : ''}`, '稍后再试');
}

function imageExt(url: string): string {
  const m = /\.(jpe?g|png|webp|gif|heic|avif)(?:[?#!]|$)/i.exec(url);
  return m ? m[1]!.toLowerCase().replace('jpeg', 'jpg') : 'jpg';
}

/** 下载图文笔记的图片（串行，每张之间稍作停顿） */
export async function downloadImages(
  ctx: FetchContext,
  urls: string[],
  headers: (url: string) => Promise<Record<string, string>>,
): Promise<string[]> {
  const dir = path.join(ctx.dir, 'images');
  fs.mkdirSync(dir, { recursive: true });
  const list = urls.slice(0, MAX_IMAGES);
  const out: string[] = [];
  for (let i = 0; i < list.length; i++) {
    if (ctx.signal.aborted) throw new VideoFailure('CANCELLED', '操作已取消');
    const u = list[i]!;
    const dest = path.join(dir, `${String(i + 1).padStart(2, '0')}.${imageExt(u)}`);
    try {
      await downloadMedia(u, dest, { headers: await headers(u), signal: ctx.signal });
      out.push(dest);
    } catch (e) {
      if (ctx.signal.aborted) throw new VideoFailure('CANCELLED', '操作已取消');
      // 单张失败跳过，不重试
    }
    ctx.report('downloading', ((i + 1) / list.length) * 100, `图片 ${i + 1}/${list.length}`);
    if (i < list.length - 1) await new Promise((r) => setTimeout(r, 300 + Math.floor(Math.random() * 500)));
  }
  if (!out.length) throw new VideoFailure('NETWORK', '图片下载失败', '稍后再试');
  return out;
}
