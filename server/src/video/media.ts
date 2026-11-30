// 媒体下载工具：单连接限速下载（支持断线 Range 续传一次）与 HLS（m3u8）转交给 ffmpeg 下载。

import fs from 'node:fs';
import path from 'node:path';
import { runProcess } from './proc.js';
import { parseTime } from './subtitles.js';

/** 默认下载限速：4 MB/s */
export const DEFAULT_RATE_LIMIT = 4 * 1024 * 1024;

export interface DownloadMediaOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  onProgress?: (received: number, total: number | null) => void;
  /** 限速（字节/秒），默认 4 MB/s；<= 0 表示不限速 */
  rateLimit?: number;
  fetchImpl?: typeof globalThis.fetch;
  /** 注入时钟（测试用） */
  now?: () => number;
  /** 注入休眠（测试用） */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface DownloadResult {
  bytes: number;
  total: number | null;
}

export interface HttpStatusError extends Error {
  status: number;
}

function makeHttpError(status: number, url: string): HttpStatusError {
  return Object.assign(new Error(`媒体下载失败（HTTP ${status}）：${url}`), { status });
}

function makeAbortError(): Error {
  const err = new Error('下载已取消');
  err.name = 'AbortError';
  return err;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(makeAbortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseContentLength(res: Response): number | null {
  const raw = res.headers.get('content-length');
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parseContentRangeTotal(res: Response): number | null {
  const raw = res.headers.get('content-range');
  if (!raw) return null;
  const m = /\/(\d+)$/.exec(raw.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** 简单的令牌桶限速器，支持注入假时钟用于单测 */
export class RateLimiter {
  private tokens: number;
  private lastMs: number;

  constructor(
    private readonly bytesPerSec: number,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void> = defaultSleep,
  ) {
    this.tokens = bytesPerSec;
    this.lastMs = now();
  }

  async consume(bytes: number, signal?: AbortSignal): Promise<void> {
    if (this.bytesPerSec <= 0 || bytes <= 0) return;
    const t = this.now();
    const elapsedSec = Math.max(0, (t - this.lastMs) / 1000);
    this.lastMs = t;
    this.tokens = Math.min(this.bytesPerSec, this.tokens + elapsedSec * this.bytesPerSec);
    this.tokens -= bytes;
    if (this.tokens < 0) {
      const waitMs = Math.ceil((-this.tokens / this.bytesPerSec) * 1000);
      await this.sleep(waitMs, signal);
      const after = this.now();
      const sleptSec = Math.max(0, (after - this.lastMs) / 1000);
      this.lastMs = after;
      this.tokens = Math.min(this.bytesPerSec, this.tokens + sleptSec * this.bytesPerSec);
    }
  }
}

function writeAll(fd: number, chunk: Uint8Array): void {
  let off = 0;
  while (off < chunk.length) {
    off += fs.writeSync(fd, chunk, off, chunk.length - off);
  }
}

/**
 * 单连接限速下载：
 * - 先写 `dest.part`，完成后原子重命名为 `dest`；
 * - 中途网络断开或流截断时，用 `Range: bytes=<received>-` 最多续传一次；
 * - HTTP 4xx/5xx 抛带 `{ status }` 的 Error，便于上层识别风控。
 */
export async function downloadMedia(
  url: string,
  dest: string,
  opts: DownloadMediaOptions = {},
): Promise<DownloadResult> {
  const {
    headers = {},
    signal,
    onProgress,
    rateLimit = DEFAULT_RATE_LIMIT,
    fetchImpl = globalThis.fetch,
    now = Date.now,
    sleep = defaultSleep,
  } = opts;

  if (signal?.aborted) throw makeAbortError();
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  try { fs.rmSync(part, { force: true }); } catch { /* 忽略 */ }

  const limiter = new RateLimiter(rateLimit, now, sleep);
  let received = 0;
  let total: number | null = null;
  let resumed = false;

  const attempt = async (offset: number): Promise<void> => {
    const reqHeaders: Record<string, string> = { ...headers };
    if (offset > 0) {
      reqHeaders.Range = `bytes=${offset}-`;
    }
    const res = await fetchImpl(url, { headers: reqHeaders, signal });
    if (!res.ok) {
      throw makeHttpError(res.status, url);
    }
    if (!res.body) {
      throw new Error('媒体下载失败：响应体为空');
    }

    let append = false;
    if (offset > 0 && res.status === 206) {
      append = true;
      const rangeTotal = parseContentRangeTotal(res);
      if (rangeTotal !== null) {
        total = rangeTotal;
      } else {
        const len = parseContentLength(res);
        if (len !== null && total === null) total = offset + len;
      }
    } else {
      // 首次请求或服务器忽略 Range 返回 200：从 0 覆盖写
      received = 0;
      total = parseContentLength(res);
    }

    const fd = fs.openSync(part, append ? 'a' : 'w');
    const reader = res.body.getReader();
    try {
      for (;;) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw makeAbortError();
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;
        writeAll(fd, value);
        received += value.length;
        onProgress?.(received, total);
        await limiter.consume(value.length, signal);
      }
    } finally {
      fs.closeSync(fd);
    }
  };

  try {
    for (;;) {
      try {
        await attempt(received);
        if (total !== null && received < total) {
          throw new Error(`媒体下载未完成（已收 ${received} / ${total} 字节）`);
        }
        break;
      } catch (err) {
        // 取消或带 HTTP 状态码的错误绝不续传
        if (signal?.aborted) throw err;
        if (err && typeof err === 'object' && 'status' in err) throw err;
        if (resumed || received <= 0) throw err;
        resumed = true;
      }
    }

    fs.renameSync(part, dest);
    onProgress?.(received, total);
    return { bytes: received, total };
  } catch (err) {
    try { fs.rmSync(part, { force: true }); } catch { /* 忽略 */ }
    throw err;
  }
}

/** 将请求头对象格式化为 ffmpeg `-headers` 所需的 `Key: Value\r\n` 字符串 */
export function formatFfmpegHeaders(headers?: Record<string, string>): string {
  if (!headers) return '';
  const lines: string[] = [];
  for (const [k, v] of Object.entries(headers)) {
    const key = k.trim();
    if (!key || v === undefined || v === null) continue;
    // 防止换行注入
    const cleanKey = key.replace(/[\r\n]/g, '');
    const cleanVal = String(v).replace(/[\r\n]/g, '');
    if (cleanKey) lines.push(`${cleanKey}: ${cleanVal}`);
  }
  return lines.length > 0 ? `${lines.join('\r\n')}\r\n` : '';
}

const FFMPEG_TIME_RE = /\btime=(\d{1,2}:\d{2}:\d{2}(?:\.\d+)?)/;

/** 交由 ffmpeg 下载 HLS（m3u8）流并封装为 mp4（`-c copy`） */
export async function downloadHls(
  tools: { ffmpeg: string; ffprobe: string },
  m3u8Url: string,
  dest: string,
  headers?: Record<string, string>,
  signal?: AbortSignal,
  onProgress?: (timeSec: number) => void,
): Promise<void> {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  try { fs.rmSync(part, { force: true }); } catch { /* 忽略 */ }

  const headerStr = formatFfmpegHeaders(headers);
  const args: string[] = ['-y', '-nostdin', '-v', 'info'];
  if (headerStr) {
    args.push('-headers', headerStr);
  }
  args.push('-i', m3u8Url, '-c', 'copy', '-f', 'mp4', part);

  try {
    const res = await runProcess(tools.ffmpeg, args, {
      signal,
      onLine: (_stream, line) => {
        if (!onProgress) return;
        const m = FFMPEG_TIME_RE.exec(line);
        if (m) {
          try {
            onProgress(parseTime(m[1]!));
          } catch { /* 忽略非法时间 */ }
        }
      },
    });
    if (res.code !== 0) {
      const tail = res.stderr.trim().split(/\r?\n/).pop() || `退出码 ${res.code}`;
      throw new Error(`HLS 下载失败：${tail}`);
    }
    fs.renameSync(part, dest);
  } catch (err) {
    try { fs.rmSync(part, { force: true }); } catch { /* 忽略 */ }
    throw err;
  }
}
