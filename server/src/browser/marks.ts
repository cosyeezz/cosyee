// 内置浏览器的收藏夹和固定的标签页：每个身份一份，存在身份目录里的 CosyeeMarks.json（删身份时随目录一起删）。
// 固定的标签页记着它对应的浏览器标签页（CDP targetId，浏览器不重启就一直有效），以及最后的地址和标题：
// 推流里的标签页列表一变就跟着更新（见 manager.ts 的 trackTabs），浏览器重启后点一下按最后的地址重新打开。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BrowserBookmark, BrowserHistoryItem, BrowserMarks, BrowserPin } from '@cosyee/shared';
import { HttpError } from '../workspaces.js';

export const MARKS_FILE = 'CosyeeMarks.json';
const MAX_BOOKMARKS = 500;
const MAX_PINS = 20;
const MAX_URL = 4000;
const MAX_TITLE = 300;
/** CDP targetId：32 位十六进制 */
export const TARGET_ID = /^[0-9A-F]{32}$/i;
const MARK_ID = /^[0-9a-f]{12}$/;

/** 只收 http(s) 地址 */
export function markUrl(input: unknown): string {
  if (typeof input !== 'string' || !input.trim()) throw new HttpError(400, '缺少地址');
  if (input.length > MAX_URL) throw new HttpError(400, '地址过长');
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    throw new HttpError(400, '地址无效');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new HttpError(400, '只能收藏 http / https 地址');
  return u.href;
}

/** 标题：去掉控制字符，截断；空的用地址 */
/** 页面加载完之前（以及 agent-browser 的标签页列表里）标题是去掉协议的地址，这种不算标题 */
export function placeholderTitle(title: string, url: string): boolean {
  if (!title) return true;
  const bare = (u: string) => u.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/$/, '');
  return bare(title) === bare(url);
}

export function markTitle(input: unknown, url: string): string {
  const s = typeof input === 'string' ? input.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
  return [...(s || url)].slice(0, MAX_TITLE).join('');
}

function newId(taken: { id: string }[]): string {
  let id: string;
  do id = crypto.randomBytes(6).toString('hex');
  while (taken.some((x) => x.id === id));
  return id;
}

function readFile(file: string): BrowserMarks {
  let j: { bookmarks?: unknown; pins?: unknown } = {};
  try {
    j = JSON.parse(fs.readFileSync(file, 'utf8')) as typeof j;
  } catch { /* 没有文件：都是空的 */ }
  const ok = (x: unknown): x is Record<string, unknown> =>
    !!x && typeof x === 'object' && MARK_ID.test(String((x as { id?: unknown }).id)) && typeof (x as { url?: unknown }).url === 'string';
  const bookmarks: BrowserBookmark[] = (Array.isArray(j.bookmarks) ? j.bookmarks : []).filter(ok).map((b) => ({
    id: String(b.id),
    url: String(b.url),
    title: typeof b.title === 'string' ? b.title : String(b.url),
  }));
  const pins: BrowserPin[] = (Array.isArray(j.pins) ? j.pins : []).filter(ok).map((p) => ({
    id: String(p.id),
    url: String(p.url),
    title: typeof p.title === 'string' ? p.title : String(p.url),
    targetId: typeof p.targetId === 'string' && TARGET_ID.test(p.targetId) ? p.targetId : null,
  }));
  return { bookmarks: bookmarks.slice(0, MAX_BOOKMARKS), pins: pins.slice(0, MAX_PINS) };
}

/** 推流里的一个标签页（只取用得到的字段） */
export interface LiveTab {
  targetId: string;
  url: string;
  title: string;
}

/** 一个身份的收藏夹和固定标签页；读一次缓存在内存里，改了就整份写回 */
export class MarksStore {
  private data: BrowserMarks | null = null;

  constructor(private readonly dir: string) {}

  private file(): string {
    return path.join(this.dir, MARKS_FILE);
  }

  private load(): BrowserMarks {
    this.data ??= readFile(this.file());
    return this.data;
  }

  private save(next: BrowserMarks): BrowserMarks {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file()}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.file());
    this.data = next;
    return this.get();
  }

  get(): BrowserMarks {
    const d = this.load();
    return { bookmarks: d.bookmarks.map((b) => ({ ...b })), pins: d.pins.map((p) => ({ ...p })) };
  }

  /** 收藏；同一个地址已经收藏过就只更新标题 */
  addBookmark(urlIn: unknown, titleIn: unknown): BrowserMarks {
    const url = markUrl(urlIn);
    const title = markTitle(titleIn, url);
    const d = this.load();
    if (d.bookmarks.some((b) => b.url === url)) {
      return this.save({ ...d, bookmarks: d.bookmarks.map((b) => (b.url === url ? { ...b, title } : b)) });
    }
    if (d.bookmarks.length >= MAX_BOOKMARKS) throw new HttpError(409, `收藏夹最多 ${MAX_BOOKMARKS} 项`);
    return this.save({ ...d, bookmarks: [...d.bookmarks, { id: newId(d.bookmarks), url, title }] });
  }

  removeBookmark(id: unknown): BrowserMarks {
    const d = this.load();
    return this.save({ ...d, bookmarks: d.bookmarks.filter((b) => b.id !== id) });
  }

  /** 固定一个标签页；已经固定过就原样返回 */
  addPin(targetId: unknown, urlIn: unknown, titleIn: unknown): BrowserMarks {
    if (typeof targetId !== 'string' || !TARGET_ID.test(targetId)) throw new HttpError(400, '标签页无效');
    const url = markUrl(urlIn);
    const d = this.load();
    if (d.pins.some((p) => p.targetId === targetId)) return this.get();
    if (d.pins.length >= MAX_PINS) throw new HttpError(409, `最多固定 ${MAX_PINS} 个标签页`);
    return this.save({ ...d, pins: [...d.pins, { id: newId(d.pins), url, title: markTitle(titleIn, url), targetId }] });
  }

  removePin(id: unknown): BrowserMarks {
    const d = this.load();
    return this.save({ ...d, pins: d.pins.filter((p) => p.id !== id) });
  }

  pin(id: unknown): BrowserPin {
    const p = this.load().pins.find((x) => x.id === id);
    if (!p) throw new HttpError(404, '没有这个固定的标签页');
    return { ...p };
  }

  /** 固定的标签页换了对应的浏览器标签页（按地址重新打开之后） */
  setPinTarget(id: string, targetId: string): BrowserMarks {
    const d = this.load();
    return this.save({ ...d, pins: d.pins.map((p) => (p.id === id ? { ...p, targetId } : p)) });
  }

  /** 推流里的标签页列表变了：固定的标签页跟着记下最后的地址和标题（只记 http(s)，没变不写盘）。返回是否有变化 */
  track(tabs: LiveTab[]): boolean {
    const d = this.load();
    let changed = false;
    const pins = d.pins.map((p) => {
      const t = p.targetId ? tabs.find((x) => x.targetId === p.targetId) : undefined;
      if (!t || !/^https?:\/\//i.test(t.url) || t.url.length > MAX_URL) return p;
      const title = placeholderTitle(t.title, t.url) ? (t.url === p.url ? p.title : markTitle('', t.url)) : markTitle(t.title, t.url);
      if (t.url === p.url && title === p.title) return p;
      changed = true;
      return { ...p, url: t.url, title };
    });
    if (changed) this.save({ ...d, pins });
    return changed;
  }

  /** 地址栏联想：和输入匹配的收藏（每个空格分开的词都要出现在地址或标题里） */
  search(query: string, max: number): BrowserHistoryItem[] {
    const words = query.trim().toLowerCase().replace(/^https?:\/\//, '').split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    return this.load()
      .bookmarks.filter((b) => {
        const hay = `${b.url.toLowerCase()} ${b.title.toLowerCase()}`;
        return words.every((w) => hay.includes(w));
      })
      .slice(0, max)
      .map((b) => ({ url: b.url, title: b.title, bookmark: true }));
  }
}
