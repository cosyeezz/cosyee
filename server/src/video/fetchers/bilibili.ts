// B站接口封装（view 元数据与付费预检、WBI 签名、字幕列表与内容、官方 AI 总结）。

import { createHash } from 'node:crypto';
import { VideoFailure } from '../api.js';
import { detectRisk } from '../risk.js';

const BILI_REFERER = 'https://www.bilibili.com/';

/** B站 WBI 标准 64 位重排表 */
const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
];

/** 按 WBI 重排表生成 32 位 mixinKey */
export function mixinKey(imgKey: string, subKey: string): string {
  const orig = imgKey + subKey;
  let out = '';
  for (const idx of MIXIN_KEY_ENC_TAB) {
    if (idx < orig.length) out += orig[idx];
  }
  return out.slice(0, 32);
}

/** 计算 B站 WBI 签名查询串（含 wts 与 w_rid） */
export function signWbi(
  params: Record<string, string | number>,
  imgKey: string,
  subKey: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): string {
  const merged: Record<string, string | number> = { ...params, wts: Math.floor(nowSec) };
  const keys = Object.keys(merged).sort();
  const query = keys
    .map((k) => {
      const val = String(merged[k]).replace(/[!'()*]/g, '');
      return `${encodeURIComponent(k)}=${encodeURIComponent(val)}`;
    })
    .join('&');
  const key = mixinKey(imgKey, subKey);
  const wRid = createHash('md5').update(query + key).digest('hex');
  return `${query}&w_rid=${wRid}`;
}

export interface BiliPage {
  cid: number;
  page: number;
  part: string;
  duration: number;
}

export interface BiliViewInfo {
  bvid: string;
  aid: number;
  cid: number;
  title: string;
  author: string;
  upMid: number;
  pubdate: number;
  duration: number;
  desc: string;
  cover: string;
  pages: BiliPage[];
}

export interface SubtitleCue {
  start: number;
  end: number;
  text: string;
}

export interface BiliConclusionOutline {
  title: string;
  timestamp: number;
  items: Array<{ content: string; timestamp: number }>;
}

export interface BiliConclusion {
  summary: string;
  outline: BiliConclusionOutline[];
}

const UNAVAILABLE_CODES = new Set([-404, 62002, 62004, 62012]);

/** 解析 B站 /x/web-interface/view 响应，包含付费预检与不可用识别 */
export function parseBiliView(json: unknown): BiliViewInfo {
  if (!json || typeof json !== 'object') {
    throw new VideoFailure('EMPTY_RESULT', 'B站视频信息响应为空');
  }
  const obj = json as {
    code?: number;
    message?: string;
    data?: {
      bvid?: string;
      aid?: number;
      cid?: number;
      title?: string;
      pubdate?: number;
      duration?: number;
      desc?: string;
      pic?: string;
      owner?: { mid?: number; name?: string };
      rights?: { pay?: number; ugc_pay?: number };
      is_upower_exclusive?: boolean;
      pages?: Array<{ cid?: number; page?: number; part?: string; duration?: number }>;
    };
  };

  if (typeof obj.code === 'number' && obj.code !== 0) {
    if (UNAVAILABLE_CODES.has(obj.code)) {
      throw new VideoFailure('UNAVAILABLE', 'B站视频不存在、已删除或不可见');
    }
    throw new VideoFailure('EMPTY_RESULT', `获取B站视频信息失败（code=${obj.code}）`);
  }

  const d = obj.data;
  if (!d) {
    throw new VideoFailure('EMPTY_RESULT', 'B站视频信息缺少数据字段');
  }

  if (d.rights?.pay === 1 || d.rights?.ugc_pay === 1 || d.is_upower_exclusive === true) {
    throw new VideoFailure('PAID_CONTENT', '该B站视频为付费或充电专属内容，不支持绕过');
  }

  const pages: BiliPage[] = Array.isArray(d.pages)
    ? d.pages
      .filter((p) => typeof p?.cid === 'number')
      .map((p, idx) => ({
        cid: p.cid!,
        page: typeof p.page === 'number' ? p.page : idx + 1,
        part: typeof p.part === 'string' ? p.part : '',
        duration: typeof p.duration === 'number' ? p.duration : 0,
      }))
    : [];

  return {
    bvid: d.bvid ?? '',
    aid: typeof d.aid === 'number' ? d.aid : 0,
    cid: typeof d.cid === 'number' ? d.cid : (pages[0]?.cid ?? 0),
    title: d.title ?? '',
    author: d.owner?.name ?? '',
    upMid: typeof d.owner?.mid === 'number' ? d.owner.mid : 0,
    pubdate: typeof d.pubdate === 'number' ? d.pubdate : 0,
    duration: typeof d.duration === 'number' ? d.duration : 0,
    desc: d.desc ?? '',
    cover: d.pic ?? '',
    pages,
  };
}

function extractKeyFromUrl(u: string): string {
  const clean = u.split('?')[0];
  const base = clean.slice(clean.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? base.slice(0, dot) : base;
}

export interface BilibiliApiOptions {
  fetch?: typeof fetch;
  ua: string;
  cookie: string;
  pace: () => Promise<void>;
  signal?: AbortSignal;
}

export class BilibiliApi {
  private readonly fetchImpl: typeof fetch;
  private readonly ua: string;
  private readonly cookie: string;
  private readonly pace: () => Promise<void>;
  private readonly signal?: AbortSignal;
  private wbiKeys: { imgKey: string; subKey: string } | null = null;

  constructor(o: BilibiliApiOptions) {
    this.fetchImpl = o.fetch ?? fetch;
    this.ua = o.ua;
    this.cookie = o.cookie;
    this.pace = o.pace;
    this.signal = o.signal;
  }

  private async requestJson(url: string, withCookie = true): Promise<unknown> {
    if (this.signal?.aborted) {
      throw new VideoFailure('CANCELLED', '操作已取消');
    }
    await this.pace();
    if (this.signal?.aborted) {
      throw new VideoFailure('CANCELLED', '操作已取消');
    }

    const headers: Record<string, string> = {
      'user-agent': this.ua,
      referer: BILI_REFERER,
    };
    if (withCookie && this.cookie) {
      headers.cookie = this.cookie;
    }

    let res: Response;
    try {
      res = await this.fetchImpl(url, { headers, signal: this.signal });
    } catch (err) {
      if (this.signal?.aborted) throw new VideoFailure('CANCELLED', '操作已取消');
      throw err;
    }

    const body = await res.text();
    const risk = detectRisk({ status: res.status, body, url: res.url || url, platform: 'bilibili' });
    if (risk) {
      throw new VideoFailure('SECURITY_BLOCK', risk, '在内置浏览器手动打开B站确认正常后再试');
    }

    if (res.status >= 500) {
      throw new VideoFailure('NETWORK', `B站接口返回服务端错误（HTTP ${res.status}）`);
    }
    if (!res.ok) {
      throw new VideoFailure('UNAVAILABLE', `B站接口请求失败（HTTP ${res.status}）`);
    }

    try {
      return JSON.parse(body);
    } catch {
      throw new VideoFailure('EMPTY_RESULT', 'B站接口返回的不是有效 JSON');
    }
  }

  private async getWbiKeys(): Promise<{ imgKey: string; subKey: string }> {
    if (this.wbiKeys) return this.wbiKeys;
    const json = (await this.requestJson('https://api.bilibili.com/x/web-interface/nav')) as {
      data?: { wbi_img?: { img_url?: string; sub_url?: string } };
    };
    const imgUrl = json?.data?.wbi_img?.img_url;
    const subUrl = json?.data?.wbi_img?.sub_url;
    if (!imgUrl || !subUrl) {
      throw new VideoFailure('EMPTY_RESULT', '未能从B站 nav 接口获取 WBI 签名密钥');
    }
    this.wbiKeys = {
      imgKey: extractKeyFromUrl(imgUrl),
      subKey: extractKeyFromUrl(subUrl),
    };
    return this.wbiKeys;
  }

  /** 获取视频元数据（支持 BV 号或 av 号） */
  async view(bvidOrAid: string): Promise<BiliViewInfo> {
    const trimmed = bvidOrAid.trim();
    const qs = /^av(\d+)$/i.test(trimmed)
      ? `aid=${trimmed.slice(2)}`
      : (/^\d+$/.test(trimmed) ? `aid=${trimmed}` : `bvid=${encodeURIComponent(trimmed)}`);
    const json = await this.requestJson(`https://api.bilibili.com/x/web-interface/view?${qs}`);
    return parseBiliView(json);
  }

  /** 获取视频字幕（含 AI 字幕），优先中文，返回按时间排列的字幕数组 */
  async subtitles(bvid: string, cid: number): Promise<SubtitleCue[]> {
    const { imgKey, subKey } = await this.getWbiKeys();
    const signed = signWbi({ bvid, cid }, imgKey, subKey);
    const json = (await this.requestJson(`https://api.bilibili.com/x/player/wbi/v2?${signed}`)) as {
      code?: number;
      data?: {
        subtitle?: {
          subtitles?: Array<{
            lan?: string;
            lan_doc?: string;
            subtitle_url?: string;
          }>;
        };
      };
    };

    const list = json?.data?.subtitle?.subtitles;
    if (!Array.isArray(list) || list.length === 0) return [];

    const valid = list.filter((s) => typeof s?.subtitle_url === 'string' && s.subtitle_url.trim().length > 0);
    if (valid.length === 0) return [];

    const chosen =
      valid.find((s) => /(?:^zh|ai-zh)/i.test(s.lan ?? '') || (s.lan_doc ?? '').includes('中文')) ??
      valid[0];

    let subUrl = chosen.subtitle_url!.trim();
    if (subUrl.startsWith('//')) subUrl = `https:${subUrl}`;

    const subJson = (await this.requestJson(subUrl, false)) as {
      body?: Array<{ from?: number; to?: number; content?: string }>;
    };

    if (!Array.isArray(subJson?.body)) return [];
    return subJson.body
      .filter((c) => typeof c?.content === 'string' && c.content.trim().length > 0)
      .map((c) => ({
        start: typeof c.from === 'number' ? c.from : 0,
        end: typeof c.to === 'number' ? c.to : 0,
        text: c.content!.trim(),
      }));
  }

  /** 获取 B站官方 AI 视频总结与大纲 */
  async conclusion(bvid: string, cid: number, upMid: number): Promise<BiliConclusion | null> {
    const { imgKey, subKey } = await this.getWbiKeys();
    const signed = signWbi({ bvid, cid, up_mid: upMid }, imgKey, subKey);
    const json = (await this.requestJson(
      `https://api.bilibili.com/x/web-interface/view/conclusion/get?${signed}`,
    )) as {
      code?: number;
      data?: {
        code?: number;
        model_result?: {
          summary?: string;
          outline?: Array<{
            title?: string;
            timestamp?: number;
            part_outline?: Array<{ content?: string; timestamp?: number }>;
          }>;
        };
      };
    };

    if (json?.code !== 0) return null;
    const mr = json.data?.model_result;
    if (!mr) return null;

    const summary = typeof mr.summary === 'string' ? mr.summary.trim() : '';
    const outline: BiliConclusionOutline[] = Array.isArray(mr.outline)
      ? mr.outline.map((sec) => ({
        title: typeof sec.title === 'string' ? sec.title : '',
        timestamp: typeof sec.timestamp === 'number' ? sec.timestamp : 0,
        items: Array.isArray(sec.part_outline)
          ? sec.part_outline.map((it) => ({
            content: typeof it.content === 'string' ? it.content : '',
            timestamp: typeof it.timestamp === 'number' ? it.timestamp : 0,
          }))
          : [],
      }))
      : [];

    if (!summary && outline.length === 0) return null;
    return { summary, outline };
  }
}
