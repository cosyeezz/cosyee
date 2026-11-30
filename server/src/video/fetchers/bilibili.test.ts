import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { VideoFailure } from '../api.js';
import { BilibiliApi, mixinKey, parseBiliView, signWbi } from './bilibili.js';

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../shared/fixtures/video',
);

function readFixtureJson(name: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8'));
}

describe('WBI 签名', () => {
  it('使用官方测试向量校验 mixinKey 与 signWbi', () => {
    const imgKey = '7cd084941338484aae1ad9425b84077c';
    const subKey = '4932caff0ff746eab6f01bf08b70ac45';
    expect(mixinKey(imgKey, subKey)).toHaveLength(32);

    const signed = signWbi(
      { foo: '114', bar: '514', zab: '1919810' },
      imgKey,
      subKey,
      1702204169,
    );
    expect(signed).toBe('bar=514&foo=114&wts=1702204169&zab=1919810&w_rid=8f6f2b5b3d485fe1886cec6a0be8c5d4');
  });

  it('过滤特殊字符并将空格编码为 %20', () => {
    const signed = signWbi(
      { q: "hello 'world'!(1)*" },
      '7cd084941338484aae1ad9425b84077c',
      '4932caff0ff746eab6f01bf08b70ac45',
      1700000000,
    );
    expect(signed).toContain('q=hello%20world1&wts=1700000000&w_rid=');
  });
});

describe('parseBiliView', () => {
  it('解析正常 view fixture', () => {
    const info = parseBiliView(readFixtureJson('bilibili-view.json'));
    expect(info.bvid).toBe('BV1xx411c7mD');
    expect(info.aid).toBe(170001);
    expect(info.cid).toBe(279786);
    expect(info.title).toBe('示例技术分享：深入理解异步调度');
    expect(info.author).toBe('示例UP主');
    expect(info.upMid).toBe(10086);
    expect(info.duration).toBe(312);
    expect(info.pages).toHaveLength(2);
    expect(info.pages[1]).toEqual({ cid: 279787, page: 2, part: '第二部分：实战演示', duration: 152 });
  });

  it('付费 / 充电专属视频抛出 PAID_CONTENT', () => {
    expect(() =>
      parseBiliView({ code: 0, data: { bvid: 'BV1', rights: { ugc_pay: 1 } } }),
    ).toThrowError(VideoFailure);

    try {
      parseBiliView({ code: 0, data: { bvid: 'BV1', is_upower_exclusive: true } });
    } catch (e) {
      expect((e as VideoFailure).code).toBe('PAID_CONTENT');
    }
  });

  it('视频不存在（-404 / 62002）抛出 UNAVAILABLE', () => {
    for (const code of [-404, 62002]) {
      try {
        parseBiliView({ code, message: '啥都木有' });
        expect.unreachable('应当抛错');
      } catch (e) {
        expect((e as VideoFailure).code).toBe('UNAVAILABLE');
      }
    }
  });
});

describe('BilibiliApi', () => {
  it('串联 view / nav / subtitles / conclusion 并遵守 pace 与 Referer', async () => {
    const viewJson = readFixtureJson('bilibili-view.json');
    const playerJson = readFixtureJson('bilibili-player-v2.json');
    const subJson = readFixtureJson('bilibili-subtitle.json');
    const conclusionJson = readFixtureJson('bilibili-conclusion.json');
    const navJson = {
      code: 0,
      data: {
        wbi_img: {
          img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
          sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
        },
      },
    };

    let paceCount = 0;
    const requestedUrls: string[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      const headers = new Headers(init?.headers);
      expect(headers.get('referer')).toBe('https://www.bilibili.com/');
      expect(headers.get('user-agent')).toBe('TestUA');

      if (url.includes('/x/web-interface/view?')) {
        return new Response(JSON.stringify(viewJson), { status: 200 });
      }
      if (url.includes('/x/web-interface/nav')) {
        return new Response(JSON.stringify(navJson), { status: 200 });
      }
      if (url.includes('/x/player/wbi/v2?')) {
        expect(url).toContain('w_rid=');
        return new Response(JSON.stringify(playerJson), { status: 200 });
      }
      if (url === 'https://aisubtitle.example.invalid/zh.json') {
        return new Response(JSON.stringify(subJson), { status: 200 });
      }
      if (url.includes('/x/web-interface/view/conclusion/get?')) {
        expect(url).toContain('w_rid=');
        return new Response(JSON.stringify(conclusionJson), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const api = new BilibiliApi({
      fetch: mockFetch,
      ua: 'TestUA',
      cookie: 'SESSDATA=demo',
      pace: async () => { paceCount++; },
      signal: new AbortController().signal,
    });

    const view = await api.view('BV1xx411c7mD');
    expect(view.title).toBe('示例技术分享：深入理解异步调度');

    const subs = await api.subtitles(view.bvid, view.cid);
    expect(subs).toEqual([
      { start: 0.5, end: 3.2, text: '大家好，今天聊聊异步调度。' },
      { start: 3.5, end: 7.8, text: '首先看任务队列的串行控制。' },
    ]);

    const conc = await api.conclusion(view.bvid, view.cid, view.upMid);
    expect(conc?.summary).toContain('异步任务队列');
    expect(conc?.outline).toHaveLength(2);
    expect(conc?.outline[0].items[0]).toEqual({ content: '介绍单槽位排队原理', timestamp: 12 });

    // view(1) + nav(1) + player/v2(1) + subtitle(1) + conclusion(1) = 5 次请求（nav 被缓存）
    expect(paceCount).toBe(5);
    expect(requestedUrls.filter((u) => u.includes('/nav'))).toHaveLength(1);
  });

  it('响应触发风控 -352 时抛出 SECURITY_BLOCK', async () => {
    const mockFetch = (async () =>
      new Response(JSON.stringify({ code: -352, message: '风控校验失败' }), { status: 200 })) as typeof fetch;

    const api = new BilibiliApi({
      fetch: mockFetch,
      ua: 'TestUA',
      cookie: '',
      pace: async () => {},
      signal: new AbortController().signal,
    });

    await expect(api.view('BV1xx411c7mD')).rejects.toMatchObject({ code: 'SECURITY_BLOCK' });
  });
});
