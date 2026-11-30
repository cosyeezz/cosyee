// B站：先用接口拿元数据（含付费预检）、字幕（CC / AI）与官方 AI 总结，各请求之间 2–5 秒间隔；视频再交给 yt-dlp（不重复拿字幕）。
import { VideoFailure } from '../api.js';
import { cookieHeader, filterCookies } from '../cookies.js';
import type { OutlineItem } from '../indexDoc.js';
import { BilibiliApi, type BiliConclusion, type SubtitleCue } from './bilibili.js';
import { formatEpoch, overLimitNote, type FetchContext, type FetchResult } from './types.js';
import { fetchWithYtdlp } from './ytdlp.js';

/** 风控 / 取消必须继续往上抛；其余失败（无字幕、无总结）当作没有 */
function optional<T>(p: Promise<T>, fallback: T): Promise<T> {
  return p.catch((e: unknown) => {
    if (e instanceof VideoFailure && (e.code === 'SECURITY_BLOCK' || e.code === 'CANCELLED' || e.code === 'AUTH_REQUIRED')) throw e;
    if (e instanceof Error && e.name === 'AbortError') throw e;
    return fallback;
  });
}

export function conclusionOutline(c: BiliConclusion | null): OutlineItem[] | undefined {
  if (!c?.outline.length) return undefined;
  return c.outline.map((o) => ({
    time: o.timestamp,
    title: o.title,
    ...(o.items.length ? { summary: o.items.map((i) => i.content).filter(Boolean).join('；') } : {}),
  }));
}

/** 链接里的分 P（?p=2），默认第 1 P */
export function pageIndex(url: string): number {
  try {
    const p = Number(new URL(url).searchParams.get('p'));
    return Number.isInteger(p) && p > 0 ? p : 1;
  } catch {
    return 1;
  }
}

export async function fetchBilibili(ctx: FetchContext): Promise<FetchResult> {
  if (!ctx.id) return fetchWithYtdlp(ctx);
  const cookie = cookieHeader(filterCookies(await ctx.cookies(), ['bilibili.com']), 'https://www.bilibili.com/');
  const api = new BilibiliApi({ ua: ctx.ua, cookie, pace: ctx.pace, signal: ctx.signal });

  ctx.report('opening', null, '读取视频信息');
  const view = await api.view(ctx.id);
  const pi = pageIndex(ctx.url);
  const page = view.pages.find((p) => p.page === pi) ?? view.pages[0];
  const cid = page?.cid ?? view.cid;
  const duration = page?.duration ?? view.duration;

  let cues: SubtitleCue[] = [];
  if (ctx.wantSubs) {
    ctx.report('opening', null, '读取字幕');
    cues = await optional(api.subtitles(view.bvid, cid), []);
  }
  ctx.report('opening', null, '读取 AI 总结');
  const conclusion = await optional(api.conclusion(view.bvid, cid, view.upMid), null);

  const meta: FetchResult = {
    title: view.pages.length > 1 && page?.part ? `${view.title}（P${page.page} ${page.part}）` : view.title,
    author: view.author,
    publishedAt: formatEpoch(view.pubdate),
    duration,
    description: view.desc,
    ...(conclusion?.summary ? { aiSummary: conclusion.summary } : {}),
    ...(conclusionOutline(conclusion) ? { outline: conclusionOutline(conclusion) } : {}),
    ...(cues.length ? { segments: cues, transcriptSource: 'platform_sub' as const } : {}),
  };
  if (duration > ctx.maxSeconds) return { ...meta, overviewOnly: true, note: overLimitNote(ctx.maxSeconds) };

  const url = `https://www.bilibili.com/video/${view.bvid}/${pi > 1 ? `?p=${pi}` : ''}`;
  await ctx.pace();
  const got = await fetchWithYtdlp({ ...ctx, url, wantSubs: false });
  if (got.overviewOnly) return { ...meta, overviewOnly: true, note: got.note };
  return { ...meta, videoPath: got.videoPath, duration: meta.duration ?? got.duration };
}
