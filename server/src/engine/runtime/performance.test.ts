import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { EngineSession } from '../contract.js';
import { SessionEvents } from './events.js';
import { fixture } from './fake-adapter.js';
import { testSessionSpec } from '../testing/specFixture.js';

it('按游标补发一万条 1 KiB 增量', async () => {
  const stream = new SessionEvents('test', {}, {});
  const cursor = { epoch: stream.epoch, seq: 0 };
  const data = { type: 'stream_event', event: { delta: { type: 'text_delta', text: 'x'.repeat(1024) } } };
  for (let i = 0; i < 10000; i++) stream.publish('message', data);
  stream.finish();
  const start = performance.now();
  let count = 0;
  for await (const event of stream.events(cursor)) {
    if (event.kind !== 'message' || event.seq !== ++count) throw new Error('补发顺序或内容不符');
  }
  const ms = performance.now() - start;
  console.info('补发 10000 条耗时 %s ms', ms.toFixed(2));
  expect(count).toBe(10000);
  expect(ms).toBeLessThanOrEqual(1000);
});

function percentiles(ms: number[]) {
  const sorted = ms.slice().sort((a, b) => a - b);
  const at = (p: number) => Number(sorted[Math.ceil(p * ms.length) - 1].toFixed(3));
  return { p50: at(0.5), p95: at(0.95) };
}

async function firstText(s: EngineSession) {
  const { epoch, lastSeq } = await s.info();
  const iter = s.events({ epoch, seq: lastSeq })[Symbol.asyncIterator]();
  const next = iter.next();
  const input = { messageId: randomUUID(), content: [{ type: 'text' as const, text: 'test' }] };
  const begin = performance.now();
  const sent = s.send(input);
  try {
    let event = await next;
    while (!event.done) {
      if (event.value.kind === 'message' && (event.value.data as { type: string }).type === 'assistant') {
        return performance.now() - begin;
      }
      event = await iter.next();
    }
    throw new Error('缺少首字');
  } finally { await sent; await iter.return?.(); }
}

it('同一个模拟驱动直接 prompt 与宿主运行时 send 的额外首字延迟', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'engine-latency-'));
  const f = fixture(true, { database: join(dir, 'latency.sqlite'), workRoot: dir });
  try {
    const engine = await f.registry.get(f.type);
    const s = await engine.open({ cwd: dir });
    await s.warm();
    const { driver, account } = await f.registry.placement.driver((await s.info()).account);
    const { resources } = await f.registry.resources.resolve(engine.request(s.record));
    let received = 0;
    const direct = await driver.start({ sessionId: 'direct', account, cwd: dir,
      spec: testSessionSpec('claude', 'chat', { sessionId: 'direct' }),
      resources, model: 'one', systemPrompt: '' }, (e) => {
      if (e.kind === 'message' && (e.data as { type: string }).type === 'assistant') received = performance.now();
    });
    const baseline: number[] = [], runtime: number[] = [], cold: number[] = [];
    try {
      for (let i = -10; i < 100; i++) {
        const turn = { turnId: randomUUID(), messages: [{ messageId: randomUUID(), source: 'user' as const,
          content: [{ type: 'text' as const, text: 'test' }] }] };
        const script = () => f.script([{ kind: 'text', text: '字' }]);
        script();
        const begin = performance.now();
        await direct.prompt(turn);
        if (received < begin) throw new Error('直接驱动缺少首字');
        const raw = received - begin;
        script();
        const hot = await firstText(s);
        await s.close();
        script();
        const restart = await firstText(s);
        if (i >= 0) { baseline.push(raw); runtime.push(hot); cold.push(restart); }
      }
    } finally { await direct.close(); }
    const extra = (times: number[]) => percentiles(times.map((ms, i) => ms - baseline[i]));
    console.info('直连首字 ms', { direct: percentiles(baseline), warm: percentiles(runtime),
      warmExtra: extra(runtime), restart: percentiles(cold), restartExtra: extra(cold) });
    expect(extra(runtime).p95).toBeLessThanOrEqual(50);
    expect(extra(cold).p95).toBeLessThanOrEqual(50);
  } finally {
    await f.dispose();
    await rm(dir, { force: true, recursive: true });
  }
});
