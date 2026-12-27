import { setTestRunning } from './sessionFixture.js';
import fs from 'node:fs';
import os from 'node:os';
import { expect, it, vi } from 'vitest';
import { cwd, directoryFixture, engines, epoch, question } from './directoryFixture.js';

const count = 1000;
const histories = [500, 2000, 5000];
function history(turns: number) {
  const entries = [];
  for (let i = 0; i < turns; i++) {
    const user = question(`u${i}`, epoch + i * 2);
    entries.push({ ...user, parentUuid: i ? `a${i - 1}` : null }, {
      type: 'assistant', uuid: `a${i}`, parentUuid: user.uuid,
      timestamp: new Date(epoch + i * 2 + 1).toISOString(),
      message: { id: `m${i}`, role: 'assistant', model: 'synthetic', content: [{ type: 'text', text: '答'.repeat(128) }] },
    });
  }
  return entries;
}

function workload() {
  const { write, open, store, pins, dots } = directoryFixture();
  const files = [];
  for (let i = 0; i < count; i++) {
    const id = String(i);
    const turns = histories[i];
    files.push(write(id, i, turns ? history(turns) : [question(id, epoch + i)]));
    if (i % 100 === 0) pins.pin(id, cwd);
    if (i % 25 === 0) setTestRunning(dots, id, true);
  }
  write('removed', 0, [question('removed')]);
  store.state.deleted.removed = { cwd, title: '删除', deletedAt: epoch };
  write('hidden', 1, [question('hidden')]);
  return {
    files,
    fresh() {
      const query = open({
        engineOf: id => engines[Number(id) % engines.length],
        accountOf: id => `account-${Number(id) % 15}`,
        hiddenOf: id => id === 'hidden' ? { target: 'skill:cosyee:browser', stage: 'struct' } : null,
      });
      for (let i = 0; i < count; i += 3) {
        if (i % 2) query.sessions.transcripts.titles.seed(String(i), cwd, '生成中');
        else query.sessions.transcripts.titles.seed(String(i), cwd, '', 'manual', `标题 ${i}`);
      }
      return query;
    },
  };
}

it('千行列表读盘：三份大文件各读头尾并补扫，热查不打开转录，追加只重扫一份', async () => {
  const { fresh, files } = workload();
  const { get } = fresh();
  const readdir = vi.spyOn(fs.promises, 'readdir');
  const stat = vi.spyOn(fs.promises, 'stat');
  const open = vi.spyOn(fs.promises, 'open');
  const stream = vi.spyOn(fs, 'createReadStream');
  async function measure() {
    for (const spy of [readdir, stat, open, stream]) spy.mockClear();
    const rows = await get('sessions');
    expect(rows).toHaveLength(count);
    const transcripts = (calls: readonly unknown[][]) => calls.filter(([file]) => String(file).endsWith('.jsonl')).length;
    return { dirs: readdir.mock.calls.length, stat: transcripts(stat.mock.calls), open: transcripts(open.mock.calls), stream: transcripts(stream.mock.calls) };
  }
  expect(await measure()).toEqual({ dirs: 2, stat: 1000, open: 1003, stream: 3 });
  // Windows 首次读取本身可能触发访问时间通知，先单列这一轮核验。
  const first = await measure();
  console.log('directory-first-hot', first);
  expect(first).toMatchObject({ dirs: 2, open: 0, stream: 0 });
  expect(await measure()).toEqual({ dirs: 2, stat: 0, open: 0, stream: 0 });
  fs.appendFileSync(files[5]!, JSON.stringify(question('追加')) + '\n');
  expect(await measure()).toEqual({ dirs: 2, stat: 1, open: 1, stream: 0 });
}, 30_000);

function percentiles(times: number[]) {
  const sorted = [...times].sort((a, b) => a - b);
  const at = (q: number) => Number(sorted[Math.ceil(q * sorted.length) - 1]!.toFixed(2));
  return { n: times.length, p50: at(0.5), p95: at(0.95) };
}

it.runIf(process.env.COSYEE_DIRECTORY_BENCH === '1')('间隔查询：每次都过期，分别统计返回前和后台的文件核验', async () => {
  const { fresh } = workload();
  const { request, sessions } = fresh();
  const now = performance.now.bind(performance);
  let elapsed = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now() + elapsed);
  await request('sessions');
  await request('sessions');
  const times: number[] = [], foreground: number[] = [];
  const stat = fs.promises.stat;
  let started = 0, finished = 0;
  try {
    fs.promises.stat = ((file, options) => {
      if (!String(file).endsWith('.jsonl')) return stat(file, options);
      started++;
      return stat(file, options).finally(() => finished++);
    }) as typeof stat;
    for (let i = 0; i < 40; i++) {
      elapsed += 5000;
      const start = now();
      const body = await request('sessions');
      times.push(now() - start);
      foreground.push(started);
      if (JSON.parse(body).length !== count) throw new Error('列表不完整');
      await vi.waitFor(() => expect(finished).toBe(count), { interval: 10, timeout: 5000 });
      await new Promise<void>(resolve => setImmediate(resolve));
      started = finished = 0;
    }
  } finally {
    fs.promises.stat = stat;
    await sessions.transcripts.flushScanCache();
  }
  console.log('directory-spaced', JSON.stringify({ ...percentiles(times), foreground: percentiles(foreground), max: Math.max(...foreground) }));
  expect(Math.max(...foreground)).toBe(0);
}, 120_000);

// 冷指新查询实例，操作系统页缓存不清。计入处理函数和 JSON 序列化，不含客户端解析。
it.runIf(process.env.COSYEE_DIRECTORY_BENCH === '1')('列表与长历史打开耗时（毫秒）', async () => {
  const { fresh, files } = workload();
  const cold: number[] = [], hot: number[] = [];
  const pages = histories.map(() => [] as number[]);
  for (let sample = 0; sample < 20; sample++) {
    const { request, close } = fresh();
    for (let i = 0; i <= 10; i++) {
      const start = performance.now();
      const body = await request('sessions');
      (i ? hot : cold).push(performance.now() - start);
      if (JSON.parse(body).length !== count) throw new Error('列表不完整');
    }
    for (const [i, turns] of histories.entries()) {
      const start = performance.now();
      const body = await request(`sessions/${i}/history?turns=1`);
      pages[i]!.push(performance.now() - start);
      if (JSON.parse(body).range.totalTurns !== turns) throw new Error(`历史轮数不符：${turns}`);
    }
    close();
  }
  console.log('directory-bench', JSON.stringify({
    node: process.version, os: [os.platform(), os.release(), os.arch()], cpu: os.cpus()[0]?.model,
    logical: os.cpus().length, memoryGiB: Math.round(os.totalmem() / 2 ** 30),
    cold: percentiles(cold), hot: percentiles(hot),
    history: pages.map((times, i) => ({ turns: histories[i], bytes: fs.statSync(files[i]!).size, ...percentiles(times) })),
  }));
}, 240_000);
