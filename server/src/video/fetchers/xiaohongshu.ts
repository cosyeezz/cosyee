// 小红书：后台标签打开笔记页（短链由浏览器跟随），只读页面已有的 __INITIAL_STATE__，不发额外接口请求。
// 视频笔记下载视频；图文笔记下载图片（跳过抽帧）。
import path from 'node:path';
import { VideoFailure } from '../api.js';
import { assertNoRisk, downloadFirst, downloadImages, mediaHeaders, openPage, snapshot } from './browserPage.js';
import { parseInitialState, parseXhsState, type XhsNote } from './xhsParse.js';
import { formatEpoch, overLimitNote, type FetchContext, type FetchResult } from './types.js';

const REFERER = 'https://www.xiaohongshu.com/';
const DOMAINS = ['xiaohongshu.com', 'xhscdn.com'];

/** 读 window.__INITIAL_STATE__：对象里有 undefined / 函数，先在页面里转成能 JSON 化的文本 */
const STATE_JS = `(() => {
  try {
    const s = window.__INITIAL_STATE__;
    if (!s) return '';
    const seen = new WeakSet();
    return JSON.stringify(s, (k, v) => {
      if (v && typeof v === 'object') {
        if (seen.has(v)) return undefined;
        seen.add(v);
        if ('_rawValue' in v && '_value' in v) return v._rawValue;
        if ('__v_isRef' in v && 'value' in v) return v.value;
      }
      return typeof v === 'function' ? undefined : v;
    });
  } catch (e) { return ''; }
})()`;

function noteIdOf(url: string, fallback?: string): string | undefined {
  return /\/(?:explore|discovery\/item|item)\/([0-9a-f]{24})/i.exec(url)?.[1] ?? fallback;
}

export async function fetchXiaohongshu(ctx: FetchContext): Promise<FetchResult> {
  const note = await openPage(ctx, async (tab): Promise<XhsNote | null> => {
    const page = await snapshot(tab);
    assertNoRisk('xiaohongshu', page, tab.status());
    if (/\/website-login|\/login\b/.test(page.url)) {
      throw new VideoFailure('AUTH_REQUIRED', '小红书要求登录后才能查看这篇笔记', '在内置浏览器打开小红书登录后再试（上下文面板「视频」里有登录入口）');
    }
    let text = await tab.evaluate<string>(STATE_JS).catch(() => '');
    if (!text) {
      const html = await tab.evaluate<string>('document.documentElement.outerHTML').catch(() => '');
      text = html;
    }
    let state: unknown = null;
    try {
      state = text ? parseInitialState(text) : null;
    } catch {
      state = null;
    }
    const n = state ? parseXhsState(state, noteIdOf(page.url, ctx.id)) : null;
    if (!n && /登录后|扫码登录|登录查看/.test(page.text)) {
      throw new VideoFailure('AUTH_REQUIRED', '小红书要求登录后才能查看这篇笔记', '在内置浏览器打开小红书登录后再试（上下文面板「视频」里有登录入口）');
    }
    if (!n && /笔记不存在|已被删除|无法浏览|暂时无法查看/.test(page.text)) {
      throw new VideoFailure('UNAVAILABLE', '笔记不存在、已删除或不可见');
    }
    return n;
  });

  if (!note) {
    throw new VideoFailure('EMPTY_RESULT', '没有从页面里读到笔记数据', '分享链接需要带 xsec_token；可以在内置浏览器里打开链接确认');
  }

  const time = note.time > 1e12 ? note.time / 1000 : note.time;
  const meta: FetchResult = {
    title: note.title || undefined,
    author: note.author || undefined,
    publishedAt: formatEpoch(time),
    description: note.desc || undefined,
    ...(note.durationSec ? { duration: note.durationSec } : {}),
  };
  const headers = (u: string) => mediaHeaders(ctx, REFERER, u, DOMAINS);

  if (note.type !== 'video') {
    const images = await downloadImages(ctx, note.images, headers);
    return { ...meta, images };
  }
  if (meta.duration && meta.duration > ctx.maxSeconds) return { ...meta, overviewOnly: true, note: overLimitNote(ctx.maxSeconds) };
  const urls = [...(note.videoUrls ?? []), ...(note.videoUrl ? [note.videoUrl] : [])].filter((u, i, a) => a.indexOf(u) === i);
  if (!urls.length) throw new VideoFailure('EMPTY_RESULT', '笔记数据里没有视频地址');
  const dest = path.join(ctx.dir, 'video.mp4');
  await downloadFirst(ctx, urls, dest, headers);
  return { ...meta, videoPath: dest };
}
