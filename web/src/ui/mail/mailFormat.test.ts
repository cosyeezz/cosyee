import { describe, expect, it } from 'vitest';
import type { MailPreset } from '@cosyee/shared';
import { buildMailDoc, hasRemoteContent, listDate, presetForEmail, senderName } from './mailFormat';

describe('mailFormat', () => {
  it('识别远程图片与背景图', () => {
    expect(hasRemoteContent('<p>hi</p><img src="data:image/png;base64,AA">')).toBe(false);
    expect(hasRemoteContent('<img alt=x src="https://t.example.com/p.gif">')).toBe(true);
    expect(hasRemoteContent('<img src=//cdn.example.com/a.png>')).toBe(true);
    expect(hasRemoteContent('<td style="background:url(\'http://x/y.png\')">')).toBe(true);
    expect(hasRemoteContent('<a href="https://example.com">link</a>')).toBe(false);
    expect(hasRemoteContent('<img srcset="a.png 1x, https://x.example/b.png 2x">')).toBe(true);
    expect(hasRemoteContent('<table background="https://x.example/bg.jpg">')).toBe(true);
    expect(hasRemoteContent('<style>@import url(https://x.example/a.css)</style>')).toBe(true);
    expect(hasRemoteContent('<img src="data:image/png;base64,AA//BB">')).toBe(false);
  });

  it('CSP 默认拦远程内容，放开后允许图片、外链样式与字体', () => {
    expect(buildMailDoc('<b>x</b>', false)).toContain("img-src data: cid:;");
    expect(buildMailDoc('<b>x</b>', false)).not.toContain('https:');
    expect(buildMailDoc('<b>x</b>', true)).toContain('img-src data: cid: http: https:');
    expect(buildMailDoc('<b>x</b>', true)).toContain("style-src 'unsafe-inline' http: https:");
    expect(buildMailDoc('<b>x</b>', true)).toContain('font-src data: http: https:');
    expect(buildMailDoc('<b>x</b>', true)).not.toContain('table{');
    expect(buildMailDoc('<b>x</b>', true)).toContain("default-src 'none'");
    expect(buildMailDoc('<b>x</b>', true)).toContain('<base target="_blank">');
  });

  it('压住邮件自带的深色模式，正文固定浅色', () => {
    const html = '<style>@media (prefers-color-scheme: dark ) { td { color:#fff !important } }'
      + '@media screen and (PREFERS-COLOR-SCHEME:dark){p{color:#fff}}'
      + '@media not (prefers-color-scheme: dark){p{color:#000}}'
      + '@media (prefers-color-scheme: light){p{color:#111}}</style>';
    const doc = buildMailDoc(html, false);
    expect(doc).not.toMatch(/prefers-color-scheme\s*:\s*dark/i);
    expect(doc).toContain('@media (max-width:0px) { td');
    expect(doc).toContain('@media screen and (max-width:0px){p');
    expect(doc).toContain('@media not (max-width:0px){p');
    expect(doc).toContain('(prefers-color-scheme: light)');
    expect(doc).toContain('<meta name="color-scheme" content="light only">');
    expect(doc).toContain('color-scheme:light only!important');
  });

  it('列表日期：今天时分、昨天、今年月日、往年年月日', () => {
    const now = new Date(2026, 11, 9, 15, 0).getTime();
    expect(listDate(new Date(2026, 11, 9, 9, 5).getTime(), now)).toBe('09:05');
    expect(listDate(new Date(2026, 11, 8, 23, 0).getTime(), now)).toBe('昨天');
    expect(listDate(new Date(2026, 2, 1).getTime(), now)).toBe('3月1日');
    expect(listDate(new Date(2025, 2, 1).getTime(), now)).toBe('2025/3/1');
  });

  it('发件人显示名回退到地址', () => {
    expect(senderName({ name: ' ', address: 'a@b.com' })).toBe('a@b.com');
    expect(senderName(null)).toBe('（无发件人）');
  });

  it('按邮箱后缀匹配预设', () => {
    const presets: MailPreset[] = [
      { id: 'gmail', name: 'Gmail', host: 'imap.gmail.com', port: 993, secure: true, domains: ['gmail.com'] },
      { id: 'custom', name: '自定义', host: '', port: 993, secure: true, domains: [] },
    ];
    expect(presetForEmail('X@Gmail.com', presets)?.id).toBe('gmail');
    expect(presetForEmail('x@corp.cn', presets)?.id).toBe('custom');
    expect(presetForEmail('nope', presets)).toBeUndefined();
  });
});
