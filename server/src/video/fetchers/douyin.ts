// 抖音：后台标签打开视频页，被动读取页面自己的 aweme/detail 响应或 SSR 数据；都拿不到才在页面里请求一次 detail（签名由页面自己处理）。
import path from 'node:path';
import { VideoFailure } from '../api.js';
import { detectRisk } from '../risk.js';
import { assertNoRisk, downloadFirst, downloadImages, mediaHeaders, openPage, snapshot } from './browserPage.js';
import { parseDouyinDetail, parseDouyinSsr, type DouyinItem } from './douyinParse.js';
import { formatEpoch, overLimitNote, type FetchContext, type FetchResult } from './types.js';

const DETAIL_RE = /\/aweme\/v1\/web\/aweme\/detail\//;
const REFERER = 'https://www.douyin.com/';
const DOMAINS = ['douyin.com', 'douyinvod.com', 'douyinpic.com', 'zjcdn.com', 'bytecdn.cn'];

function awemeId(url: string, fallback?: string): string | undefined {
  return /\/(?:video|note|slides)\/(\d{8,})/.exec(url)?.[1] ?? /[?&](?:modal_id|aweme_id)=(\d{8,})/.exec(url)?.[1] ?? fallback;
}

function parseBody(body: string): DouyinItem | null {
  try {
    return parseDouyinDetail(JSON.parse(body));
  } catch {
    return null;
  }
}

/** 页面里请求一次 detail：走页面自己的 XHR（会被页面的签名逻辑接管），只做这一次 */
function inPageDetailJs(id: string): string {
  const q = `device_platform=webapp&aid=6383&channel=channel_pc_web&aweme_id=${id}`;
  return `new Promise((resolve) => {
    try {
      const x = new XMLHttpRequest();
      x.open('GET', '/aweme/v1/web/aweme/detail/?${q}');
      x.withCredentials = true;
      x.timeout = 15000;
      x.onload = () => resolve({ status: x.status, body: x.responseText || '' });
      x.onerror = () => resolve({ status: 0, body: '' });
      x.ontimeout = () => resolve({ status: 0, body: '' });
      x.send();
    } catch (e) { resolve({ status: 0, body: '' }); }
  })`;
}

export async function fetchDouyin(ctx: FetchContext): Promise<FetchResult> {
  const item = await openPage(ctx, async (tab) => {
    const page = await snapshot(tab);
    assertNoRisk('douyin', page, tab.status());

    // 1. 页面自己请求的 detail 响应
    const captured = (await tab.responses(DETAIL_RE)).concat((await tab.waitForResponse(DETAIL_RE, 4000)) ?? []);
    for (const r of captured) {
      const risk = detectRisk({ platform: 'douyin', status: r.status, body: r.body, url: r.url });
      if (risk) throw new VideoFailure('SECURITY_BLOCK', risk, '在内置浏览器手动打开抖音，确认能正常浏览后再试');
      const it = parseBody(r.body);
      if (it) return it;
    }
    // 2. SSR 数据
    const html = await tab.evaluate<string>('document.documentElement.outerHTML').catch(() => '');
    const ssr = parseDouyinSsr(html);
    if (ssr) return ssr;
    // 3. 页面内请求一次
    const id = awemeId(page.url, ctx.id);
    if (!id) return null;
    await ctx.pace();
    const r = await tab.evaluate<{ status: number; body: string }>(inPageDetailJs(id));
    const risk = detectRisk({ platform: 'douyin', status: r.status || undefined, body: r.body });
    if (risk) throw new VideoFailure('SECURITY_BLOCK', risk, '在内置浏览器手动打开抖音，确认能正常浏览后再试');
    if (/登录/.test(page.text) && !r.body) {
      throw new VideoFailure('AUTH_REQUIRED', '抖音要求登录后才能查看', '在内置浏览器打开抖音登录后再试（上下文面板「视频」里有登录入口）');
    }
    return parseBody(r.body);
  });

  if (!item) {
    throw new VideoFailure('EMPTY_RESULT', '没有从页面里读到视频数据', '可能是页面改版或作品已删除；可以在内置浏览器里打开链接确认');
  }

  const meta: FetchResult = {
    title: item.title || undefined,
    author: item.author || undefined,
    publishedAt: formatEpoch(item.createTime),
    ...(item.durationMs > 0 ? { duration: item.durationMs / 1000 } : {}),
    description: item.title || undefined,
  };
  const headers = (u: string) => mediaHeaders(ctx, REFERER, u, DOMAINS);

  if (item.isImages) {
    const images = await downloadImages(ctx, item.images ?? [], headers);
    return { ...meta, images };
  }
  if (meta.duration && meta.duration > ctx.maxSeconds) return { ...meta, overviewOnly: true, note: overLimitNote(ctx.maxSeconds) };
  const urls = [...(item.videoUrls ?? []), ...(item.videoUrl ? [item.videoUrl] : [])].filter((u, i, a) => a.indexOf(u) === i);
  if (!urls.length) throw new VideoFailure('EMPTY_RESULT', '页面数据里没有视频地址');
  const dest = path.join(ctx.dir, 'video.mp4');
  await downloadFirst(ctx, urls, dest, headers);
  return { ...meta, videoPath: dest };
}
