// Cookie 过滤、Netscape 格式导出与临时文件清理（绝不将 cookie 值写入日志）。

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface BrowserCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** 过期时间戳（秒）；会话 cookie 为 -1 或 0 */
  expires: number;
  httpOnly: boolean;
  secure: boolean;
}

function normalizeDomain(d: string): string {
  return d.trim().toLowerCase().replace(/^\.+/, '');
}

/** 按域名后缀过滤 cookie（.bilibili.com 与 bilibili.com 均匹配，不会误匹配 evilbilibili.com） */
export function filterCookies(all: BrowserCookie[], domains: string[]): BrowserCookie[] {
  const targets = domains.map(normalizeDomain).filter(Boolean);
  if (targets.length === 0) return [];
  return all.filter((c) => {
    const host = normalizeDomain(c.domain);
    if (!host) return false;
    return targets.some((t) => host === t || host.endsWith('.' + t));
  });
}

/** 转为 Netscape HTTP Cookie File 格式（供 yt-dlp --cookies 使用） */
export function toNetscape(cookies: BrowserCookie[]): string {
  const lines = ['# Netscape HTTP Cookie File'];
  for (const c of cookies) {
    if (!c.name || /[\r\n]/.test(c.name) || /[\r\n]/.test(c.value) || /[\r\n]/.test(c.domain)) {
      continue;
    }
    const rawDomain = c.domain.trim();
    const includeSubdomains = rawDomain.startsWith('.') ? 'TRUE' : 'FALSE';
    const domainCol = c.httpOnly ? `#HttpOnly_${rawDomain}` : rawDomain;
    const pathCol = c.path && c.path.startsWith('/') ? c.path : '/';
    const secureCol = c.secure ? 'TRUE' : 'FALSE';
    const expiresCol = Number.isFinite(c.expires) && c.expires > 0 ? String(Math.floor(c.expires)) : '0';
    lines.push([domainCol, includeSubdomains, pathCol, secureCol, expiresCol, c.name, c.value].join('\t'));
  }
  return lines.join('\n') + '\n';
}

/** 为指定 URL 构造 Cookie 请求头 */
export function cookieHeader(cookies: BrowserCookie[], url: string, nowMs = Date.now()): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return '';
  }
  const host = u.hostname.toLowerCase();
  const pathname = u.pathname || '/';
  const isHttps = u.protocol === 'https:';

  const matched: BrowserCookie[] = [];
  for (const c of cookies) {
    if (!c.name) continue;
    if (c.secure && !isHttps) continue;
    if (Number.isFinite(c.expires) && c.expires > 0 && c.expires * 1000 < nowMs) continue;

    const rawDomain = c.domain.trim().toLowerCase();
    const cleanDomain = rawDomain.replace(/^\.+/, '');
    if (!cleanDomain) continue;
    const domainOk = rawDomain.startsWith('.')
      ? host === cleanDomain || host.endsWith('.' + cleanDomain)
      : host === cleanDomain;
    if (!domainOk) continue;

    const p = c.path && c.path.startsWith('/') ? c.path : '/';
    const pathOk = pathname === p || pathname.startsWith(p.endsWith('/') ? p : p + '/');
    if (!pathOk) continue;

    matched.push(c);
  }

  return matched.map((c) => `${c.name}=${c.value}`).join('; ');
}

export interface ExportedCookies {
  file: string;
  header: string;
  count: number;
  cleanup: () => void;
}

/** 过滤并导出当前平台域名的 cookies 到 0600 临时文件，调用方需在 finally 中调用 cleanup() */
export async function exportCookies(
  get: () => Promise<BrowserCookie[]>,
  domains: string[],
  tmpDir: string,
  url?: string,
): Promise<ExportedCookies> {
  const all = await get();
  const filtered = filterCookies(all, domains);

  fs.mkdirSync(tmpDir, { recursive: true });
  const file = path.join(tmpDir, `cookies-${randomBytes(12).toString('hex')}.txt`);
  fs.writeFileSync(file, toNetscape(filtered), { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows 下 chmod 可能无效，忽略
  }

  const header = url
    ? cookieHeader(filtered, url)
    : filtered.map((c) => `${c.name}=${c.value}`).join('; ');

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      fs.unlinkSync(file);
    } catch {
      // 文件已删除或不存在，幂等忽略
    }
  };

  return { file, header, count: filtered.length, cleanup };
}
