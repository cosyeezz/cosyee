import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { downloadMedia, formatFfmpegHeaders, RateLimiter } from './media.js';

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

function makeStream(chunks: Array<Uint8Array | Error>): ReadableStream<Uint8Array> {
  let idx = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx >= chunks.length) {
        controller.close();
        return;
      }
      const item = chunks[idx++]!;
      if (item instanceof Error) {
        controller.error(item);
      } else {
        controller.enqueue(item);
      }
    },
  });
}

describe('RateLimiter', () => {
  it('使用假时钟精确计算超出限速时的等待时长', async () => {
    let clock = 1000;
    const sleeps: number[] = [];
    const limiter = new RateLimiter(
      1000, // 1000 B/s
      () => clock,
      async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    );

    // 初始桶里有 1000 字节令牌，消耗 800 不需要等待
    await limiter.consume(800);
    expect(sleeps).toEqual([]);

    // 再消耗 700，透支 500 字节 → 应等待 500ms
    await limiter.consume(700);
    expect(sleeps).toEqual([500]);
    expect(clock).toBe(1500);

    // 经过 1 秒补满 1000 令牌，再消耗 1000 无需等待
    clock += 1000;
    await limiter.consume(1000);
    expect(sleeps).toEqual([500]);
  });
});

describe('downloadMedia', () => {
  it('正常下载并原子重命名，报告进度', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vid-media-'));
    tmpDirs.push(dir);
    const dest = path.join(dir, 'video.mp4');
    const data = Buffer.from('hello-video-bytes');
    const progress: Array<[number, number | null]> = [];

    const fetchImpl: typeof globalThis.fetch = async () =>
      new Response(makeStream([data.subarray(0, 5), data.subarray(5)]), {
        status: 200,
        headers: { 'content-length': String(data.length) },
      });

    const res = await downloadMedia('https://example.com/v.mp4', dest, {
      fetchImpl,
      rateLimit: 0,
      onProgress: (r, t) => progress.push([r, t]),
    });

    expect(res).toEqual({ bytes: data.length, total: data.length });
    expect(fs.readFileSync(dest).toString()).toBe('hello-video-bytes');
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
    expect(progress[0]).toEqual([5, data.length]);
    expect(progress[progress.length - 1]).toEqual([data.length, data.length]);
  });

  it('中途断开后用 Range 续传一次并完成', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vid-media-'));
    tmpDirs.push(dir);
    const dest = path.join(dir, 'resume.mp4');
    const part1 = Buffer.from('0123456789');
    const part2 = Buffer.from('abcdefghij');
    const seenRanges: Array<string | undefined> = [];

    let call = 0;
    const fetchImpl: typeof globalThis.fetch = async (_url, init) => {
      const h = (init?.headers ?? {}) as Record<string, string>;
      seenRanges.push(h.Range);
      call++;
      if (call === 1) {
        return new Response(makeStream([part1, new Error('ECONNRESET')]), {
          status: 200,
          headers: { 'content-length': '20' },
        });
      }
      return new Response(makeStream([part2]), {
        status: 206,
        headers: { 'content-range': 'bytes 10-19/20', 'content-length': '10' },
      });
    };

    const res = await downloadMedia('https://example.com/v.mp4', dest, {
      fetchImpl,
      rateLimit: 0,
    });

    expect(call).toBe(2);
    expect(seenRanges).toEqual([undefined, 'bytes=10-']);
    expect(res).toEqual({ bytes: 20, total: 20 });
    expect(fs.readFileSync(dest).toString()).toBe('0123456789abcdefghij');
  });

  it('HTTP 4xx/5xx 抛带 status 的错误且不续传', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vid-media-'));
    tmpDirs.push(dir);
    const dest = path.join(dir, 'fail.mp4');
    let calls = 0;

    const fetchImpl: typeof globalThis.fetch = async () => {
      calls++;
      return new Response('Forbidden', { status: 403 });
    };

    await expect(
      downloadMedia('https://example.com/v.mp4', dest, { fetchImpl, rateLimit: 0 }),
    ).rejects.toMatchObject({ status: 403 });
    expect(calls).toBe(1);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
  });
});

describe('formatFfmpegHeaders', () => {
  it('格式化请求头并剥除换行符', () => {
    const s = formatFfmpegHeaders({
      'User-Agent': 'TestUA/1.0',
      Referer: 'https://example.com/\r\nEvil: 1',
      Cookie: 'a=1; b=2',
    });
    expect(s).toBe('User-Agent: TestUA/1.0\r\nReferer: https://example.com/Evil: 1\r\nCookie: a=1; b=2\r\n');
  });
});
