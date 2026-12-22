import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ensureAsset } from './assets.ts';

const content = 'release';
const spec = { label: '测试', url: 'https://example.invalid/release', size: content.length,
  sha256: createHash('sha256').update(content).digest('hex') };
const disk = () => mkdtemp(join(tmpdir(), 'cosyee-assets-'));
function reply(body: string | ReadableStream<Uint8Array>) {
  return Object.defineProperty(new Response(body), 'url', { value: spec.url });
}
afterEach(() => { vi.unstubAllGlobals(); });

it('断网重试、校验入缓存、命中不下载，损坏后重新下载', async () => {
  const dir = await disk();
  const request = vi.fn(async () => reply(content)).mockRejectedValueOnce(new Error('offline'));
  vi.stubGlobal('fetch', request);
  const target = await ensureAsset(dir, spec);
  expect(target).toBe(join(dir, spec.sha256, 'asset'));
  expect(await ensureAsset(dir, spec)).toBe(target);
  expect(request).toHaveBeenCalledTimes(2);
  await writeFile(target, 'bad');
  await ensureAsset(dir, spec);
  expect(request).toHaveBeenCalledTimes(3);
  expect(await readFile(target, 'utf8')).toBe(content);
});

it('错误摘要不发布，覆盖文件损坏不替换', async () => {
  const dir = await disk();
  const request = vi.fn(async () => reply('bad'));
  vi.stubGlobal('fetch', request);
  await expect(ensureAsset(dir, spec)).rejects.toThrow('校验失败');
  expect(await readdir(join(dir, spec.sha256))).toEqual([]);
  const file = join(dir, 'local');
  await writeFile(file, 'bad');
  await expect(ensureAsset(dir, spec, file)).rejects.toThrow('校验失败');
  expect(request).toHaveBeenCalledTimes(1);
});

it('下载中取消清理临时文件，不自动重试', async () => {
  const dir = await disk();
  const controller = new AbortController();
  const request = vi.fn(async () => reply(new ReadableStream({ start(stream) {
    stream.enqueue(Buffer.from('a'));
    setTimeout(() => controller.abort(), 10);
  } })));
  vi.stubGlobal('fetch', request);
  await expect(ensureAsset(dir, spec, undefined, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(await readdir(join(dir, spec.sha256))).toEqual([]);
  expect(request).toHaveBeenCalledTimes(1);
});

it('下载停滞时重试一次后失败，慢速但持续的下载不受限，并报告进度', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const dir = await disk();
    const hang = vi.fn((_url: string, { signal }: { signal: AbortSignal }) =>
      new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))));
    vi.stubGlobal('fetch', hang);
    const failed = expect(ensureAsset(dir, spec)).rejects.toThrow('下载失败');
    for (const n of [1, 2]) {
      await vi.waitFor(() => expect(hang).toHaveBeenCalledTimes(n), { interval: 0 });
      await vi.advanceTimersByTimeAsync(45_000);
    }
    await failed;
    expect(await readdir(join(dir, spec.sha256))).toEqual([]);

    const slow = vi.fn(async () => reply(new ReadableStream({ async pull(stream) {
      for (const char of content) {
        await vi.advanceTimersByTimeAsync(30_000);
        stream.enqueue(Buffer.from(char));
        await new Promise(resolve => setImmediate(resolve));
      }
      stream.close();
    } }, { highWaterMark: 0 })));
    vi.stubGlobal('fetch', slow);
    const progress: number[] = [];
    await ensureAsset(dir, spec, undefined, undefined, ratio => progress.push(ratio));
    expect(slow).toHaveBeenCalledTimes(1);
    expect(progress).toEqual([.14, .28, .42, .57, .71, .85, 1]);
  } finally { vi.useRealTimers(); }
});
