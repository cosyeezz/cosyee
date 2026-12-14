import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_VIDEO_SETTINGS, type VideoJobView, type VideoSettings } from '@cosyee/shared';
import { VideoFailure } from './api.js';
import type { BrowserCookie } from './cookies.js';
import type { FetchContext, FetchResult } from './fetchers/types.js';
import { PlatformGate } from './gate.js';
import { VideoService, loggedInFrom, videoProxyFor, type VideoServiceOptions } from './service.js';
import { resetProxyRuntimeForTest, setProxyRuntime } from '../proxy/runtime.js';

const dirs: string[] = [];
const services: VideoService[] = [];
afterEach(() => {
  for (const s of services.splice(0)) s.dispose();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup(fetcher: (ctx: FetchContext) => Promise<FetchResult>, loginStates?: VideoServiceOptions['loginStates']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-svc-'));
  dirs.push(dir);
  let settings: VideoSettings = { ...DEFAULT_VIDEO_SETTINGS };
  const events: VideoJobView[] = [];
  const calls: FetchContext[] = [];
  const gate = new PlatformGate({ file: path.join(dir, 'gate.json'), sleep: async () => {}, limit: () => settings.dailyLimit });
  const wrapped = async (ctx: FetchContext) => {
    calls.push(ctx);
    return fetcher(ctx);
  };
  const svc = new VideoService({
    cacheDir: dir,
    ffmpeg: { ensure: async () => ({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }), locate: async () => null },
    ytdlp: { ensure: async () => 'yt-dlp', locate: async () => null },
    browser: {
      running: () => false,
      isUserControl: () => false,
      cdpUrl: async () => 'ws://127.0.0.1:1/devtools/browser/x',
      cookies: async () => [],
      userAgent: async () => 'UA',
    },
    speech: { transcribeSamples: async () => [], ensureStt: async () => {} },
    settings: { get: () => settings, set: (p) => (settings = { ...settings, ...p }) },
    onJob: (j) => events.push(j),
    fetchers: { youtube: wrapped, douyin: wrapped, bilibili: wrapped },
    gate,
    loginStates,
  });
  services.push(svc);
  return { svc, dir, events, calls, gate };
}

/** 图文结果：不需要 ffmpeg，能走完整流程 */
function imagesResult(ctx: FetchContext): FetchResult {
  const img = path.join(ctx.dir, 'images', '01.jpg');
  fs.mkdirSync(path.dirname(img), { recursive: true });
  fs.writeFileSync(img, 'x');
  return { title: '一篇笔记', author: '作者', images: [img] };
}

const YT = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

describe('VideoService', () => {
  it('获取 → 写 index.md；同一链接再次请求命中缓存不再联网', async () => {
    const { svc, calls, events } = setup(async (ctx) => imagesResult(ctx));
    const job = svc.inspect(YT, { sessionId: 's1' });
    expect(job.sessionId).toBe('s1');
    const done = await svc.wait(job.id, 5000);
    expect(done?.stage).toBe('done');
    const r = svc.result(job.id)!;
    expect(fs.readFileSync(r.indexPath, 'utf8')).toContain('一篇笔记');
    expect(r.images).toHaveLength(1);
    expect(events.at(-1)?.stage).toBe('done');

    const again = svc.inspect(YT, {});
    expect(again.stage).toBe('done');
    expect(again.id).not.toBe(job.id);
    expect(calls).toHaveLength(1);
  });

  it('同一视频处理中重复请求合并为一个任务', async () => {
    let release!: () => void;
    const block = new Promise<void>((r) => (release = r));
    const { svc, calls } = setup(async (ctx) => {
      await block;
      return imagesResult(ctx);
    });
    const a = svc.inspect(YT, {});
    const b = svc.inspect(YT, {});
    expect(b.id).toBe(a.id);
    release();
    expect((await svc.wait(a.id, 5000))?.stage).toBe('done');
    expect(calls).toHaveLength(1);
  });

  it('命中风控：任务失败并进入冷却，之后的请求直接报冷却', async () => {
    const { svc, gate } = setup(async () => {
      throw new VideoFailure('SECURITY_BLOCK', '出现验证码');
    });
    const j = svc.inspect(YT, {});
    const done = await svc.wait(j.id, 5000);
    expect(done?.stage).toBe('error');
    expect(done?.error?.code).toBe('SECURITY_BLOCK');
    expect(gate.status().youtube.cooldownUntil).toBeGreaterThan(Date.now());

    const k = svc.inspect('https://www.youtube.com/watch?v=aaaaaaaaaaa', {});
    const d2 = await svc.wait(k.id, 5000);
    expect(d2?.error?.code).toBe('COOLDOWN');
  });

  it('国内外平台统一跟随内置代理', async () => {
    const { svc, calls } = setup(async (ctx) => imagesResult(ctx));
    const a = svc.inspect('https://www.douyin.com/video/7300000000000000001', {});
    await svc.wait(a.id, 5000);
    const b = svc.inspect(YT, {});
    await svc.wait(b.id, 5000);
    expect(calls[0]!.proxy).toBeNull();
    expect(calls[1]!.proxy).toBeNull();
  });

  it('inspect 将任务 profile 透传给浏览器能力', async () => {
    const seen: Record<string, string | undefined> = {};
    const { svc } = setup(async (ctx) => {
      await ctx.cookies();
      await ctx.cdpUrl();
      ctx.browserBusy();
      return imagesResult(ctx);
    });
    // 测试 fixture 的浏览器替换为带记录的实现
    const browser = (svc as unknown as { o: VideoServiceOptions }).o.browser;
    browser.userAgent = async (p?: string) => { seen.ua = p; return 'UA'; };
    browser.cookies = async (p?: string) => { seen.cookies = p; return []; };
    browser.cdpUrl = async (p?: string) => { seen.cdp = p; return 'ws://test'; };
    browser.isUserControl = (p?: string) => { seen.busy = p; return false; };
    const j = svc.inspect(YT, { profile: 'work' });
    await svc.wait(j.id, 5000);
    expect(seen).toEqual({ ua: 'work', cookies: 'work', cdp: 'work', busy: 'work' });
  });

  it('取消：任务变为 cancelled，获取器收到中止信号', async () => {
    let seen: AbortSignal | null = null;
    const { svc } = setup(
      (ctx) =>
        new Promise((_, reject) => {
          seen = ctx.signal;
          ctx.signal.addEventListener('abort', () => reject(new VideoFailure('CANCELLED', '已取消')));
        }),
    );
    const j = svc.inspect(YT, {});
    for (let i = 0; i < 50 && !seen; i++) await new Promise((r) => setTimeout(r, 10));
    expect(svc.cancel(j.id)).toBe(true);
    expect(svc.job(j.id)?.stage).toBe('cancelled');
    expect((seen as AbortSignal | null)?.aborted).toBe(true);
  });

  it('什么都没拿到时报 EMPTY_RESULT', async () => {
    const { svc } = setup(async () => ({ title: 'x' }));
    const j = svc.inspect(YT, {});
    expect((await svc.wait(j.id, 5000))?.error?.code).toBe('EMPTY_RESULT');
  });

  it('status 的登录态和冷却来自 loginStates 与闸门，覆盖全部站点', async () => {
    const { svc, gate } = setup(async (ctx) => imagesResult(ctx), async () => ({
      states: { bilibili: true, douyin: false, xiaohongshu: null, youtube: null, tiktok: null, x: true, linuxdo: false, 'wechat-mp': null },
      checkedAt: 123,
      source: 'file',
    }));
    gate.markBlocked('x', '测试');
    const st = await svc.status();
    expect(st.platforms.find((p) => p.platform === 'bilibili')?.loggedIn).toBe(true);
    const x = st.sites.find((s) => s.platform === 'x')!;
    expect(x).toMatchObject({ loggedIn: true, checkedAt: 123, source: 'file', cooldownReason: '测试' });
    expect(x.cooldownUntil).not.toBeNull();
    expect(st.sites.find((s) => s.platform === 'linuxdo')?.loggedIn).toBe(false);
  });

  it('本地文件不存在直接报错', () => {
    const { svc } = setup(async (ctx) => imagesResult(ctx));
    expect(() => svc.inspect(path.join(os.tmpdir(), 'nope-404.mp4'), {})).toThrow(VideoFailure);
  });

  it('status 汇总设置、平台、任务；清空缓存', async () => {
    const { svc } = setup(async (ctx) => imagesResult(ctx));
    const j = svc.inspect(YT, {});
    await svc.wait(j.id, 5000);
    const st = await svc.status();
    expect(st.platforms.map((p) => p.platform)).toContain('bilibili');
    expect(st.platforms.find((p) => p.platform === 'youtube')?.today).toBe(1);
    expect(st.platforms.every((p) => p.loggedIn === null)).toBe(true);
    expect(st.sites.map((s) => s.platform)).toEqual(['bilibili', 'douyin', 'xiaohongshu', 'youtube', 'tiktok', 'x', 'linuxdo', 'wechat-mp']);
    expect(st.sites.find((s) => s.platform === 'youtube')).toMatchObject({ category: 'video', login: 'cookie', today: 1, loggedIn: null, source: 'none' });
    const wx = st.sites.find((s) => s.platform === 'wechat-mp')!;
    expect(wx).toMatchObject({ category: 'community', login: 'none', loggedIn: null });
    expect(wx.today).toBeUndefined();
    expect(st.jobs.map((x) => x.id)).toContain(j.id);
    expect(st.cacheBytes).toBeGreaterThan(0);
    await svc.clearCache();
    expect((await svc.status()).cacheBytes).toBe(0);
  });
});

describe('videoProxyFor', () => {
  afterEach(() => resetProxyRuntimeForTest());
  it('统一跟随网关', () => {
    expect(videoProxyFor()).toBeNull();
    setProxyRuntime({ mode: 'custom', gatewayPort: 18080 });
    expect(videoProxyFor()).toBe('http://127.0.0.1:18080');
  });
});

describe('loggedInFrom', () => {
  const c = (domain: string, name: string, expires = -1): BrowserCookie => ({ name, value: 'v', domain, path: '/', expires, httpOnly: true, secure: true });
  it('按平台登录 cookie 判断', () => {
    expect(loggedInFrom([c('.bilibili.com', 'SESSDATA')], 'bilibili')).toBe(true);
    expect(loggedInFrom([c('.bilibili.com', 'buvid3')], 'bilibili')).toBe(false);
    expect(loggedInFrom([c('.bilibili.com', 'SESSDATA', 1)], 'bilibili')).toBe(false);
    expect(loggedInFrom([c('.youtube.com', 'SAPISID')], 'youtube')).toBe(true);
    expect(loggedInFrom([c('.xiaohongshu.com', 'web_session'), c('.xiaohongshu.com', 'id_token')], 'xiaohongshu')).toBe(true);
    expect(loggedInFrom([c('.xiaohongshu.com', 'web_session'), c('.xiaohongshu.com', 'a1')], 'xiaohongshu')).toBe(false);
    expect(loggedInFrom([], 'generic')).toBeNull();
  });
});
