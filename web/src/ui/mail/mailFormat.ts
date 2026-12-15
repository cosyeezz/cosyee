// 邮件面板的纯函数：正文沙箱文档、远程资源判定、日期与发件人显示、分类元信息、按邮箱后缀匹配预设。
import type { MailAddress, MailCategory, MailPreset } from '@cosyee/shared';
import type { BadgeVariant } from '../kit';

/** HTML 正文里是否引用了远程资源（图片、srcset、背景图、外链样式、视频封面） */
export function hasRemoteContent(html: string): boolean {
  return /\b(?:src|background|poster)\s*=\s*["']?\s*(?:https?:)?\/\//i.test(html)
    || /\bsrcset\s*=\s*["'][^"']*https?:\/\//i.test(html)
    || /url\(\s*["']?\s*(?:https?:)?\/\//i.test(html)
    || /@import\s+(?:url\()?\s*["']?\s*(?:https?:)?\/\//i.test(html)
    || /<link\b[^>]*\bhref\s*=\s*["']?\s*(?:https?:)?\/\//i.test(html);
}

/**
 * 正文 iframe 的 srcdoc：
 * - CSP 禁止一切脚本；remote=true 时放开 http(s) 图片、外链样式与字体
 * - <base target="_blank">：链接在新窗口打开（iframe sandbox 允许 popups）
 * - 不改写邮件自身排版：只去掉 body 外边距、给没写样式的邮件一个可读的默认字体；
 *   邮件按白底设计，正文区固定浅色。固定宽度的邮件由阅读区按容器宽度整体缩放（见 MailReader）。
 * - 固定浅色还要压住邮件自带的深色模式：WebKit（macOS 客户端）里 iframe 的 prefers-color-scheme 跟随系统外观，
 *   不看 color-scheme，Google 等邮件的 `@media (prefers-color-scheme: dark)` 会把文字改白、背景改透明，在白底上整片空白。
 *   所以把该媒体特性改写成恒不成立的条件，并以 !important 锁定 color-scheme。
 */
export function buildMailDoc(html: string, remote: boolean): string {
  const net = remote ? ' http: https:' : '';
  const csp = `default-src 'none'; img-src data: cid:${net}; style-src 'unsafe-inline'${net}; font-src data:${net}; media-src data:`;
  const body = neutralizeDarkMode(html);
  const base = [
    'html{color-scheme:light only!important;background:#fff}',
    'body{margin:0;padding:16px 20px;font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#1d1c1a;overflow-wrap:break-word}',
    'img{max-width:100%;height:auto}',
    'pre{white-space:pre-wrap}',
  ].join('');
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="color-scheme" content="light only"><meta name="referrer" content="no-referrer"><base target="_blank"><style>${base}</style></head><body>${body}</body></html>`;
}

/** `(prefers-color-scheme: dark)` → 恒不成立的 `(max-width:0px)`；`not (...)` 随之恒成立，与浅色模式语义一致 */
export function neutralizeDarkMode(html: string): string {
  return html.replace(/\(\s*prefers-color-scheme\s*:\s*dark\s*\)/gi, '(max-width:0px)');
}

/** 分类的显示名与语气；tag=false 的分类在列表里不打标签 */
export const CATEGORY_META: Record<MailCategory, { name: string; tone: BadgeVariant; tag: boolean }> = {
  important: { name: '重要', tone: 'warn', tag: true },
  code: { name: '验证码', tone: 'ok', tag: true },
  bill: { name: '账单', tone: 'accent', tag: true },
  subscription: { name: '订阅', tone: 'accent', tag: true },
  social: { name: '社交', tone: 'neutral', tag: false },
  notification: { name: '通知', tone: 'neutral', tag: false },
  promo: { name: '推广', tone: 'neutral', tag: true },
  spam: { name: '垃圾', tone: 'danger', tag: true },
};

/** 头部副标题里的同步时间 */
export function syncedText(ts: number, now = Date.now()): string {
  const min = Math.floor((now - ts) / 60_000);
  if (min < 1) return '刚刚同步';
  if (min < 60) return `${min} 分钟前同步`;
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())} 同步`;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** 列表里的日期：今天显示时分，今年显示月日，更早显示年月日 */
export function listDate(ts: number, now = Date.now()): string {
  const d = new Date(ts);
  const n = new Date(now);
  if (d.toDateString() === n.toDateString()) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const y = new Date(now - 86_400_000);
  if (d.toDateString() === y.toDateString()) return '昨天';
  if (d.getFullYear() === n.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

/** 正文头部的完整时间 */
export function fullDate(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function senderName(a: MailAddress | null): string {
  if (!a) return '（无发件人）';
  return a.name.trim() || a.address || '（无发件人）';
}

export function addrText(a: MailAddress): string {
  return a.name.trim() && a.address ? `${a.name} <${a.address}>` : a.name || a.address;
}

export function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 按邮箱后缀找预设；找不到返回 custom（或 undefined，预设表里没有 custom 时） */
export function presetForEmail(email: string, presets: readonly MailPreset[]): MailPreset | undefined {
  const domain = email.trim().toLowerCase().split('@')[1];
  if (!domain) return undefined;
  return presets.find((p) => p.domains.includes(domain)) ?? presets.find((p) => p.id === 'custom');
}
