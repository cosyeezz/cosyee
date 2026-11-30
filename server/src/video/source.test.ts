import { describe, expect, it } from 'vitest';
import { VideoFailure } from './api.js';
import {
  cacheKey,
  cookieDomains,
  extractUrl,
  isDomestic,
  needsBrowserFollow,
  parseSource,
  resolveShortLink,
} from './source.js';

describe('extractUrl', () => {
  it('从抖音/小红书/B站分享文案提取首个链接并去除尾部标点', () => {
    expect(
      extractUrl('8.23 复制打开抖音，看看【示例】https://v.douyin.com/iRNBho6u/，好有趣！'),
    ).toBe('https://v.douyin.com/iRNBho6u/');

    expect(
      extractUrl('【技术分享】 https://b23.tv/abc1234）快来看'),
    ).toBe('https://b23.tv/abc1234');

    expect(
      extractUrl('小红书笔记推荐 http://xhslink.com/a/xyz999。点击查看'),
    ).toBe('http://xhslink.com/a/xyz999');

    expect(extractUrl('没有任何链接的纯文本')).toBeNull();
  });
});

describe('parseSource', () => {
  it('识别本地视频路径（Windows/POSIX/file://）并拒绝非视频扩展名', () => {
    expect(parseSource('C:\\Videos\\demo.mp4')).toEqual({
      kind: 'file',
      path: 'C:\\Videos\\demo.mp4',
    });
    expect(parseSource('"/tmp/screen.MOV"')).toEqual({
      kind: 'file',
      path: '/tmp/screen.MOV',
    });
    expect(parseSource('file:///C:/Videos/clip.mkv')).toEqual({
      kind: 'file',
      path: expect.stringMatching(/clip\.mkv$/),
    });

    expect(() => parseSource('C:\\docs\\readme.pdf')).toThrowError(VideoFailure);
    try {
      parseSource('/tmp/photo.png');
    } catch (e) {
      expect(e).toBeInstanceOf(VideoFailure);
      expect((e as VideoFailure).code).toBe('UNSUPPORTED_URL');
    }
  });

  it('解析各平台单视频链接并提取 id', () => {
    expect(parseSource('https://youtu.be/dQw4w9WgXcQ?si=abc')).toEqual({
      kind: 'url',
      platform: 'youtube',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      id: 'dQw4w9WgXcQ',
    });
    expect(parseSource('https://www.youtube.com/shorts/abcdefghijk')).toEqual({
      kind: 'url',
      platform: 'youtube',
      url: 'https://www.youtube.com/watch?v=abcdefghijk',
      id: 'abcdefghijk',
    });
    expect(parseSource('https://www.bilibili.com/video/BV1xx411c7mD/?p=2&spm_id=1')).toEqual({
      kind: 'url',
      platform: 'bilibili',
      url: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2',
      id: 'BV1xx411c7mD_p2',
    });
    expect(parseSource('https://www.bilibili.com/video/BV1xx411c7mD?p=1')).toEqual({
      kind: 'url',
      platform: 'bilibili',
      url: 'https://www.bilibili.com/video/BV1xx411c7mD',
      id: 'BV1xx411c7mD',
    });
    expect(parseSource('https://www.bilibili.com/video/av170001')).toEqual({
      kind: 'url',
      platform: 'bilibili',
      url: 'https://www.bilibili.com/video/av170001',
      id: 'av170001',
    });
    expect(parseSource('https://www.douyin.com/video/7310000000000000001')).toEqual({
      kind: 'url',
      platform: 'douyin',
      url: 'https://www.douyin.com/video/7310000000000000001',
      id: '7310000000000000001',
    });
    expect(parseSource('https://www.douyin.com/note/7310000000000000002')).toEqual({
      kind: 'url',
      platform: 'douyin',
      url: 'https://www.douyin.com/note/7310000000000000002',
      id: '7310000000000000002',
    });
    expect(parseSource('https://www.douyin.com/discover?modal_id=7310000000000000003')).toEqual({
      kind: 'url',
      platform: 'douyin',
      url: 'https://www.douyin.com/video/7310000000000000003',
      id: '7310000000000000003',
    });
    expect(
      parseSource('https://www.xiaohongshu.com/explore/65f000000000000000000001?xsec_token=tok123&xsec_source=pc'),
    ).toEqual({
      kind: 'url',
      platform: 'xiaohongshu',
      url: 'https://www.xiaohongshu.com/explore/65f000000000000000000001?xsec_token=tok123&xsec_source=pc',
      id: '65f000000000000000000001',
    });
    expect(parseSource('https://www.tiktok.com/@demo_user/video/7300000000000000001')).toEqual({
      kind: 'url',
      platform: 'tiktok',
      url: 'https://www.tiktok.com/@demo_user/video/7300000000000000001',
      id: '7300000000000000001',
    });
    expect(parseSource('https://vimeo.com/123456789')).toEqual({
      kind: 'url',
      platform: 'generic',
      url: 'https://vimeo.com/123456789',
    });
  });

  it('拒绝主页、合集、播放列表、搜索和直播链接', () => {
    const rejected = [
      'https://www.youtube.com/',
      'https://www.youtube.com/playlist?list=PL12345',
      'https://www.youtube.com/watch?list=PL12345',
      'https://www.youtube.com/results?search_query=test',
      'https://www.youtube.com/@somechannel/live',
      'https://live.bilibili.com/12345',
      'https://space.bilibili.com/10086',
      'https://search.bilibili.com/all?keyword=test',
      'https://live.douyin.com/999999',
      'https://www.douyin.com/user/MS4wLjABAAAA',
      'https://www.douyin.com/search/test',
      'https://www.xiaohongshu.com/explore',
      'https://www.xiaohongshu.com/user/profile/123456',
      'https://www.tiktok.com/@demo_user',
      'https://www.tiktok.com/@demo_user/live',
    ];
    for (const url of rejected) {
      let err: unknown;
      try {
        parseSource(url);
      } catch (e) {
        err = e;
      }
      expect(err, `应当拒绝: ${url}`).toBeInstanceOf(VideoFailure);
      expect((err as VideoFailure).code, `错误码应为 UNSUPPORTED_URL: ${url}`).toBe('UNSUPPORTED_URL');
    }
  });
});

describe('resolveShortLink', () => {
  const mockRedirectFetch = (map: Record<string, { status: number; location?: string }>) => {
    return (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const hit = map[url];
      if (!hit) return new Response('', { status: 200 });
      const headers = new Headers();
      if (hit.location) headers.set('location', hit.location);
      return new Response('', { status: hit.status, headers });
    }) as typeof fetch;
  };

  it('正常展开 b23.tv 和 v.douyin.com 短链', async () => {
    const f = mockRedirectFetch({
      'https://b23.tv/abc': { status: 302, location: 'https://www.bilibili.com/video/BV1xx411c7mD' },
    });
    const out = await resolveShortLink('https://b23.tv/abc', 'TestUA', undefined, f);
    expect(out).toBe('https://www.bilibili.com/video/BV1xx411c7mD');
  });

  it('拒绝跳转目标不在白名单内的短链', async () => {
    const f = mockRedirectFetch({
      'https://v.douyin.com/bad': { status: 302, location: 'https://evil.example.com/phish' },
    });
    await expect(resolveShortLink('https://v.douyin.com/bad', 'TestUA', undefined, f))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_URL' });
  });

  it('检测循环跳转并拒绝', async () => {
    const f = mockRedirectFetch({
      'https://b23.tv/a': { status: 302, location: 'https://b23.tv/b' },
      'https://b23.tv/b': { status: 302, location: 'https://b23.tv/a' },
    });
    await expect(resolveShortLink('https://b23.tv/a', 'TestUA', undefined, f))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_URL' });
  });

  it('超过 5 跳上限时拒绝', async () => {
    const f = mockRedirectFetch({
      'https://b23.tv/1': { status: 302, location: 'https://b23.tv/2' },
      'https://b23.tv/2': { status: 302, location: 'https://b23.tv/3' },
      'https://b23.tv/3': { status: 302, location: 'https://b23.tv/4' },
      'https://b23.tv/4': { status: 302, location: 'https://b23.tv/5' },
      'https://b23.tv/5': { status: 302, location: 'https://b23.tv/6' },
      'https://b23.tv/6': { status: 302, location: 'https://www.bilibili.com/video/BV1xx411c7mD' },
    });
    await expect(resolveShortLink('https://b23.tv/1', 'TestUA', undefined, f))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_URL' });
  });
});

describe('helper functions', () => {
  it('needsBrowserFollow / isDomestic / cacheKey / cookieDomains', () => {
    expect(needsBrowserFollow('https://xhslink.com/a/123')).toBe(true);
    expect(needsBrowserFollow('https://b23.tv/abc')).toBe(false);

    expect(isDomestic('douyin')).toBe(true);
    expect(isDomestic('xiaohongshu')).toBe(true);
    expect(isDomestic('bilibili')).toBe(true);
    expect(isDomestic('youtube')).toBe(false);
    expect(isDomestic('tiktok')).toBe(false);

    const k1 = cacheKey(parseSource('https://youtu.be/dQw4w9WgXcQ'));
    const k2 = cacheKey(parseSource('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10'));
    expect(k1).toBe('youtube:dQw4w9WgXcQ');
    expect(k1).toBe(k2);

    const g1 = cacheKey(parseSource('https://example.com/v?b=2&a=1#frag'));
    const g2 = cacheKey(parseSource('https://example.com/v?a=1&b=2'));
    expect(g1).toBe(g2);

    expect(cookieDomains('bilibili')).toEqual(['bilibili.com']);
    expect(cookieDomains('youtube')).toEqual(['youtube.com', 'google.com']);
    expect(cookieDomains('generic', 'https://video.sub.example.co.uk/watch')).toEqual(['example.co.uk']);
  });
});
