import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  cookieHeader,
  exportCookies,
  filterCookies,
  toNetscape,
  type BrowserCookie,
} from './cookies.js';

const SAMPLE_COOKIES: BrowserCookie[] = [
  {
    name: 'SESSDATA',
    value: 'secret-sess',
    domain: '.bilibili.com',
    path: '/',
    expires: 1800000000,
    httpOnly: true,
    secure: true,
  },
  {
    name: 'bili_jct',
    value: 'csrf123',
    domain: 'bilibili.com',
    path: '/',
    expires: -1,
    httpOnly: false,
    secure: false,
  },
  {
    name: 'evil',
    value: 'nope',
    domain: 'evilbilibili.com',
    path: '/',
    expires: 1800000000,
    httpOnly: false,
    secure: true,
  },
  {
    name: 'other',
    value: 'skip',
    domain: '.youtube.com',
    path: '/',
    expires: 1800000000,
    httpOnly: false,
    secure: true,
  },
];

describe('filterCookies', () => {
  it('按域名后缀精确过滤，不误匹配相似域名', () => {
    const res = filterCookies(SAMPLE_COOKIES, ['bilibili.com']);
    expect(res.map((c) => c.name)).toEqual(['SESSDATA', 'bili_jct']);
  });
});

describe('toNetscape', () => {
  it('生成标准 Netscape 格式，包含 HttpOnly 前缀与会话 cookie 过期 0', () => {
    const out = toNetscape(SAMPLE_COOKIES.slice(0, 2));
    const lines = out.trim().split('\n');
    expect(lines[0]).toBe('# Netscape HTTP Cookie File');
    expect(lines[1]).toBe('#HttpOnly_.bilibili.com\tTRUE\t/\tTRUE\t1800000000\tSESSDATA\tsecret-sess');
    expect(lines[2]).toBe('bilibili.com\tFALSE\t/\tFALSE\t0\tbili_jct\tcsrf123');
  });
});

describe('cookieHeader', () => {
  it('根据 URL 的域名、协议与过期时间拼装 Cookie 头', () => {
    const nowMs = 1700000000 * 1000;
    expect(cookieHeader(SAMPLE_COOKIES, 'https://api.bilibili.com/x/web-interface/view', nowMs))
      .toBe('SESSDATA=secret-sess');
    expect(cookieHeader(SAMPLE_COOKIES, 'https://bilibili.com/', nowMs))
      .toBe('SESSDATA=secret-sess; bili_jct=csrf123');
    // HTTP 请求不应发送 secure cookie
    expect(cookieHeader(SAMPLE_COOKIES, 'http://bilibili.com/', nowMs))
      .toBe('bili_jct=csrf123');
  });
});

describe('exportCookies', () => {
  it('写出临时文件并支持幂等 cleanup 删除', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-cookies-test-'));
    try {
      const exported = await exportCookies(
        async () => SAMPLE_COOKIES,
        ['bilibili.com'],
        tmpDir,
        'https://bilibili.com/',
      );
      expect(exported.count).toBe(2);
      expect(exported.header).toBe('SESSDATA=secret-sess; bili_jct=csrf123');
      expect(fs.existsSync(exported.file)).toBe(true);
      const content = fs.readFileSync(exported.file, 'utf8');
      expect(content).toContain('# Netscape HTTP Cookie File');
      expect(content).not.toContain('evilbilibili.com');

      exported.cleanup();
      expect(fs.existsSync(exported.file)).toBe(false);
      // 幂等再次调用不报错
      expect(() => exported.cleanup()).not.toThrow();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
