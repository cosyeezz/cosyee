// 抖音 detail 响应与 SSR 页面数据纯解析函数。

export interface DouyinItem {
  id: string;
  title: string;
  author: string;
  /** 发布时间（秒级时间戳） */
  createTime: number;
  /** 视频时长（毫秒） */
  durationMs: number;
  /** 是否为图文图集 */
  isImages: boolean;
  videoUrl?: string;
  videoUrls?: string[];
  images?: string[];
  cover?: string;
}

type AnyRecord = Record<string, unknown>;

function asRec(v: unknown): AnyRecord | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as AnyRecord) : null;
}

function getStr(r: AnyRecord | null, ...keys: string[]): string {
  if (!r) return '';
  for (const k of keys) {
    const v = r[k];
    if (typeof v === 'string') return v;
    if (typeof v === 'number') return String(v);
  }
  return '';
}

function getNum(r: AnyRecord | null, ...keys: string[]): number {
  if (!r) return 0;
  for (const k of keys) {
    const v = r[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Number(v);
  }
  return 0;
}

function extractUrlList(addr: unknown): string[] {
  const r = asRec(addr);
  if (!r) return [];
  const raw = r.url_list ?? r.urlList;
  if (!Array.isArray(raw)) return [];
  return raw.filter((u): u is string => typeof u === 'string' && u.trim().length > 0);
}

interface BitRateCandidate {
  urls: string[];
  height: number;
  isH264: boolean;
  bitRate: number;
}

function inferHeight(entry: AnyRecord, playAddr: AnyRecord | null): number {
  const h = getNum(playAddr, 'height') || getNum(entry, 'height');
  if (h > 0) return h;
  const gear = getStr(entry, 'gear_name', 'gearName');
  const m = gear.match(/(\d{3,4})/);
  return m ? Number(m[1]) : 0;
}

function pickVideoUrls(video: AnyRecord | null): string[] {
  if (!video) return [];
  const bitRates = video.bit_rate ?? video.bitRate;
  if (Array.isArray(bitRates) && bitRates.length > 0) {
    const candidates: BitRateCandidate[] = [];
    for (const raw of bitRates) {
      const entry = asRec(raw);
      if (!entry) continue;
      const playAddr = asRec(entry.play_addr ?? entry.playAddr);
      const urls = extractUrlList(playAddr);
      if (urls.length === 0) continue;
      const height = inferHeight(entry, playAddr);
      const isBytevc1 = getNum(entry, 'is_bytevc1', 'isBytevc1', 'is_h265', 'isH265');
      const isH264 = isBytevc1 === 0;
      const bitRate = getNum(entry, 'bit_rate', 'bitRate');
      candidates.push({ urls, height, isH264, bitRate });
    }

    if (candidates.length > 0) {
      // 优先选择 <= 720p 的流
      const under720 = candidates.filter((c) => c.height > 0 && c.height <= 720);
      const pool = under720.length > 0 ? under720 : candidates;
      pool.sort((a, b) => {
        // 优先 h264
        if (a.isH264 !== b.isH264) return a.isH264 ? -1 : 1;
        // 若都在 <=720p 池中，选分辨率最高（最接近 720p）的；若全部超 720p，选分辨率最低的
        if (under720.length > 0) {
          if (a.height !== b.height) return b.height - a.height;
        } else if (a.height > 0 && b.height > 0 && a.height !== b.height) {
          return a.height - b.height;
        }
        return b.bitRate - a.bitRate;
      });
      return pool[0].urls;
    }
  }

  // 回退到 video.play_addr.url_list
  return extractUrlList(video.play_addr ?? video.playAddr);
}

function parseAwemeObject(detail: AnyRecord): DouyinItem | null {
  const id = getStr(detail, 'aweme_id', 'awemeId');
  const title = getStr(detail, 'desc');
  const author = getStr(asRec(detail.author), 'nickname');
  const createTime = getNum(detail, 'create_time', 'createTime');
  const video = asRec(detail.video);
  const durationMs = getNum(detail, 'duration') || getNum(video, 'duration');

  // 图集（note / images）
  const rawImages = detail.images;
  const images: string[] = [];
  if (Array.isArray(rawImages)) {
    for (const img of rawImages) {
      const r = asRec(img);
      if (!r) continue;
      const list = extractUrlList(r);
      const dlList = Array.isArray(r.download_url_list) ? r.download_url_list : [];
      const first = list[0] ?? dlList.find((u): u is string => typeof u === 'string' && u.length > 0);
      if (first) images.push(first);
    }
  }

  const videoUrls = pickVideoUrls(video);
  const cover =
    extractUrlList(video?.cover)[0] ??
    extractUrlList(video?.origin_cover ?? video?.originCover)[0] ??
    images[0];

  if (!id && !title && videoUrls.length === 0 && images.length === 0) {
    return null;
  }

  const isImages = images.length > 0;
  return {
    id,
    title,
    author,
    createTime,
    durationMs,
    isImages,
    ...(videoUrls.length > 0 ? { videoUrl: videoUrls[0], videoUrls } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(cover ? { cover } : {}),
  };
}

/** 解析抖音 aweme/detail 接口 JSON 响应 */
export function parseDouyinDetail(json: unknown): DouyinItem | null {
  const root = asRec(json);
  if (!root) return null;
  const detail = asRec(root.aweme_detail) ?? asRec(root.awemeDetail) ?? (root.aweme_id || root.awemeId ? root : null);
  if (!detail) return null;
  return parseAwemeObject(detail);
}

function findAwemeInTree(node: unknown, depth = 0): AnyRecord | null {
  if (depth > 8 || !node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findAwemeInTree(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const r = node as AnyRecord;
  if (asRec(r.aweme_detail)) return asRec(r.aweme_detail);
  if (asRec(r.awemeDetail)) return asRec(r.awemeDetail);
  if ((r.aweme_id || r.awemeId) && (r.video || r.images)) return r;

  for (const val of Object.values(r)) {
    if (val && typeof val === 'object') {
      const found = findAwemeInTree(val, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function extractBalancedJson(text: string, startIdx: number): string | null {
  const open = text[startIdx];
  if (open !== '{' && open !== '[') return null;
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) return text.slice(startIdx, i + 1);
    }
  }
  return null;
}

/** 从抖音网页 SSR HTML 中解析视频或图集信息（支持 RENDER_DATA 与 window._ROUTER_DATA） */
export function parseDouyinSsr(html: string): DouyinItem | null {
  if (!html) return null;

  // 1. <script id="RENDER_DATA" ...>urlencoded JSON</script>
  const renderMatch = html.match(/<script[^>]*\bid=["']RENDER_DATA["'][^>]*>([\s\S]*?)<\/script>/i);
  if (renderMatch) {
    const raw = renderMatch[1].trim();
    if (raw) {
      const candidates = [raw];
      try {
        candidates.unshift(decodeURIComponent(raw));
      } catch {
        // 非 URL 编码时直接尝试原文
      }
      for (const text of candidates) {
        try {
          const parsed = JSON.parse(text);
          const found = findAwemeInTree(parsed);
          if (found) {
            const item = parseAwemeObject(found);
            if (item) return item;
          }
        } catch {
          // 继续尝试下一个候选
        }
      }
    }
  }

  // 2. window._ROUTER_DATA = {...}
  const routerMatch = html.match(/window\._ROUTER_DATA\s*=\s*/);
  if (routerMatch && routerMatch.index !== undefined) {
    const start = routerMatch.index + routerMatch[0].length;
    const jsonStr = extractBalancedJson(html, start);
    if (jsonStr) {
      try {
        const parsed = JSON.parse(jsonStr);
        const found = findAwemeInTree(parsed);
        if (found) {
          const item = parseAwemeObject(found);
          if (item) return item;
        }
      } catch {
        // 忽略解析失败
      }
    }
  }

  return null;
}
