import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { kiroContext } from './protocol.js';
import { KiroWindows } from './window.js';

async function setup(text?: string) {
  const home = await mkdtemp(path.join(tmpdir(), 'cosyee-kiro-'));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, 'cosyee-compact.json');
  if (text !== undefined) await writeFile(file, text);
  return { home, file, windows: await KiroWindows.open(home), read: async () => JSON.parse(await readFile(file, 'utf8')) };
}

it('窗口按占用明细反推；没有明细也没有以前的实测值就标未知，不回退到 1M', () => {
  expect(kiroContext({ usagePercentage: 13 })).toEqual({ used: null, percent: 13, window: null, measured: false });
  expect(kiroContext({ usagePercentage: 50, breakdown: { conversation: { tokens: 90_000, percent: 45 } } }))
    .toEqual({ used: 100_000, percent: 50, window: 200_000, measured: true, compactAt: 160_000 });
  expect(kiroContext({ usagePercentage: 10, summarizationThreshold: 70 }, 200_000))
    .toEqual({ used: 20_000, percent: 10, window: 200_000, measured: false, compactAt: 140_000 });
  // 太小的分项误差大，不拿来反推。
  expect(kiroContext({ usagePercentage: 1, breakdown: { tools: { tokens: 1500, percent: 0.1 } } })?.window).toBeNull();
  expect(kiroContext({})).toBeUndefined();
});

it('按模型记住实测窗口，保留旧字段、未知字段和其他会话刚写的内容', async () => {
  const s = await setup(JSON.stringify({ sessions: { a: { x: 1 } }, later: 'keep', windows: { one: 200_000, bad: 'x' } }));
  expect([s.windows.get('one'), s.windows.get('bad'), s.windows.get('two')]).toEqual([200_000, undefined, undefined]);
  await writeFile(s.file, JSON.stringify({ sessions: { b: {} }, later: 'keep', windows: { one: 200_000, other: 256_000 } }));
  s.windows.learn('two', 400_000);
  await vi.waitFor(async () => expect(await s.read()).toEqual({ sessions: { b: {} }, later: 'keep',
    windows: { one: 200_000, other: 256_000, two: 400_000 } }));
  expect(await readdir(s.home)).toEqual(['cosyee-compact.json']);
});

it('同账号的几个会话同时记下不同模型，都不丢', async () => {
  const s = await setup(JSON.stringify({ sessions: { x: {} }, windows: { old: 200_000 } }));
  const others = await Promise.all(['a', 'b', 'c'].map(() => KiroWindows.open(s.home)));
  others.forEach((windows, i) => windows.learn('m' + i, 128_000 + i));
  expect(await s.read()).toEqual({ sessions: { x: {} }, windows: { old: 200_000, m0: 128_000, m1: 128_001, m2: 128_002 } });
  expect(await readdir(s.home)).toEqual(['cosyee-compact.json']);
});

it('没有文件时新建；读不懂的文件不改动，只留在内存', async () => {
  const fresh = await setup();
  fresh.windows.learn('one', 128_000);
  await vi.waitFor(async () => expect(await fresh.read()).toEqual({ sessions: {}, windows: { one: 128_000 } }));
  const broken = await setup('{broken');
  broken.windows.learn('one', 128_000);
  await new Promise(r => setTimeout(r, 100));
  expect(broken.windows.get('one')).toBe(128_000);
  expect(await readFile(broken.file, 'utf8')).toBe('{broken');
});
