// 小红书页面 __INITIAL_STATE__ 纯解析函数（支持视频笔记与图文笔记）。

export interface XhsNote {
  id: string;
  type: 'video' | 'normal';
  title: string;
  desc: string;
  author: string;
  /** 发布时间（毫秒时间戳，若原始为秒也按原值保留） */
  time: number;
  /** 视频时长（秒） */
  durationSec?: number;
  videoUrl?: string;
  videoUrls?: string[];
  images: string[];
  cover?: string;
}

type AnyRecord = Record<string, unknown>;

function asRec(v: unknown): AnyRecord | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as AnyRecord) : null;
}

/** 将 JS 对象字面量中字符串外部的 undefined 替换为 null，避免破坏字符串内部内容 */
function replaceUndefinedOutsideStrings(input: string): string {
  let out = '';
  let i = 0;
  let inStr: '"' | "'" | null = null;
  let esc = false;
  const len = input.length;

  while (i < len) {
    const ch = input[i];
    if (inStr) {
      out += ch;
      if (esc) {
        esc = false;
      } else if (ch === '\\') {
        esc = true;
      } else if (ch === inStr) {
        inStr = null;
      }
      i++;
      continue;
    }

    if (ch === '"' || ch === "'") {
      inStr = ch;
      out += ch;
      i++;
      continue;
    }

    if (ch === 'u' && input.startsWith('undefined', i)) {
      const prev = i > 0 ? input[i - 1] : '';
      const next = i + 9 < len ? input[i + 9] : '';
      const isIdent = (c: string) => /[A-Za-z0-9_$]/.test(c);
      if (!isIdent(prev) && !isIdent(next)) {
        out += 'null';
        i += 9;
        continue;
      }
    }

    out += ch;
    i++;
  }
  return out;
}

/** 解析小红书 __INITIAL_STATE__ 文本（可为纯对象文本或包含 window.__INITIAL_STATE__= 的 HTML/脚本） */
export function parseInitialState(text: string): unknown {
  if (!text || !text.trim()) {
    throw new Error('__INITIAL_STATE__ 内容为空');
  }
  let raw = text.trim();
  const assignMatch = raw.match(/window\.__INITIAL_STATE__\s*=\s*/);
  if (assignMatch && assignMatch.index !== undefined) {
    raw = raw.slice(assignMatch.index + assignMatch[0].length);
    const scriptEnd = raw.search(/<\/script>/i);
    if (scriptEnd >= 0) raw = raw.slice(0, scriptEnd);
    raw = raw.trim().replace(/;+\s*$/, '');
  }
  const sanitized = replaceUndefinedOutsideStrings(raw);
  return JSON.parse(sanitized);
}

function collectStreamUrls(stream: AnyRecord | null): string[] {
  if (!stream) return [];
  const urls: string[] = [];
  const seen = new Set<string>();
  const add = (u: unknown) => {
    if (typeof u !== 'string') return;
    const t = u.trim();
    if (!t || seen.has(t)) return;
    seen.add(t);
    urls.push(t);
  };

  for (const codec of ['h264', 'h265', 'av1', 'h266']) {
    const list = stream[codec];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const r = asRec(item);
      if (!r) continue;
      add(r.masterUrl);
      if (Array.isArray(r.backupUrls)) {
        for (const b of r.backupUrls) add(b);
      }
    }
  }
  return urls;
}

function collectImages(imageList: unknown): string[] {
  if (!Array.isArray(imageList)) return [];
  const urls: string[] = [];
  for (const item of imageList) {
    const r = asRec(item);
    if (!r) continue;
    let url = typeof r.urlDefault === 'string' && r.urlDefault.trim() ? r.urlDefault.trim() : '';
    if (!url && Array.isArray(r.infoList)) {
      const infos = r.infoList.map(asRec).filter((x): x is AnyRecord => x !== null);
      const dft = infos.find((x) => x.imageScene === 'WB_DFT' && typeof x.url === 'string' && x.url.trim());
      const first = infos.find((x) => typeof x.url === 'string' && x.url.trim());
      url = (dft?.url as string | undefined)?.trim() ?? (first?.url as string | undefined)?.trim() ?? '';
    }
    if (!url && typeof r.url === 'string' && r.url.trim()) {
      url = r.url.trim();
    }
    if (url) urls.push(url);
  }
  return urls;
}

/** 从小红书 __INITIAL_STATE__ 对象提取单条笔记信息 */
export function parseXhsState(state: unknown, noteId?: string): XhsNote | null {
  const root = asRec(state);
  const noteSection = asRec(root?.note);
  const detailMap = asRec(noteSection?.noteDetailMap);
  if (!detailMap) return null;

  let entry: AnyRecord | null = null;
  if (noteId && asRec(detailMap[noteId])) {
    entry = asRec(detailMap[noteId]);
  } else {
    for (const val of Object.values(detailMap)) {
      const rec = asRec(val);
      const candidate = asRec(rec?.note);
      if (candidate && (candidate.noteId || candidate.title || candidate.type || candidate.desc)) {
        entry = rec;
        break;
      }
    }
  }

  const note = asRec(entry?.note);
  if (!note) return null;

  const id =
    (typeof note.noteId === 'string' && note.noteId) ||
    (typeof note.id === 'string' && note.id) ||
    noteId ||
    '';
  const type: 'video' | 'normal' = note.type === 'video' ? 'video' : 'normal';
  const title = typeof note.title === 'string' ? note.title : '';
  const desc = typeof note.desc === 'string' ? note.desc : '';
  const user = asRec(note.user);
  const author = typeof user?.nickname === 'string' ? user.nickname : '';
  const time = typeof note.time === 'number' && Number.isFinite(note.time) ? note.time : 0;

  const video = asRec(note.video);
  const capa = asRec(video?.capa);
  const durationSec = typeof capa?.duration === 'number' && Number.isFinite(capa.duration)
    ? capa.duration
    : undefined;
  const media = asRec(video?.media);
  const stream = asRec(media?.stream);
  const videoUrls = collectStreamUrls(stream);

  const images = collectImages(note.imageList);
  const cover = images[0];

  if (!id && !title && !desc && videoUrls.length === 0 && images.length === 0) {
    return null;
  }

  return {
    id,
    type,
    title,
    desc,
    author,
    time,
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(videoUrls.length > 0 ? { videoUrl: videoUrls[0], videoUrls } : {}),
    images,
    ...(cover ? { cover } : {}),
  };
}
