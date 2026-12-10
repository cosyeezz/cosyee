// 邮件面板的纯函数：正文沙箱文档、远程图片判定、日期与发件人显示、按邮箱后缀匹配预设。
import type { MailAddress, MailPreset } from '@cosyee/shared';

/** HTML 正文里是否引用了远程资源（图片、背景图、外链样式） */
export function hasRemoteContent(html: string): boolean {
  return /<img\b[^>]*\bsrc\s*=\s*["']?\s*(?:https?:)?\/\//i.test(html)
    || /url\(\s*["']?\s*(?:https?:)?\/\//i.test(html)
    || /<link\b[^>]*\bhref\s*=\s*["']?\s*(?:https?:)?\/\//i.test(html)
    || /\bbackground\s*=\s*["']?\s*(?:https?:)?\/\//i.test(html);
}

/**
 * 正文 iframe 的 srcdoc：
 * - CSP 禁止一切脚本与网络请求；remote=true 时只放开 http(s) 图片（「显示图片」）
 * - <base target="_blank">：链接在新窗口打开（iframe sandbox 允许 popups）
 * - 邮件按白底设计，正文区固定浅色，不跟随深色主题，避免反色后看不清
 */
export function buildMailDoc(html: string, remote: boolean): string {
  const img = remote ? "img-src data: cid: https: http:" : 'img-src data: cid:';
  const csp = `default-src 'none'; ${img}; style-src 'unsafe-inline'; font-src data:; media-src data:`;
  const base = [
    'html{color-scheme:light}',
    'body{margin:0;padding:16px 20px;font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#1d1c1a;background:#fff;overflow-wrap:anywhere}',
    'img{max-width:100%;height:auto}',
    'table{max-width:100%}',
    'pre{white-space:pre-wrap}',
    'a{color:#1a5fb4}',
  ].join('');
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><base target="_blank"><style>${base}</style></head><body>${html}</body></html>`;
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
