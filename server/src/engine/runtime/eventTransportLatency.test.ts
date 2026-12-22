import { cpus, freemem } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { assistantText } from '../consumers/turn.js';
import { carriers, withTransports, type Arm, type Carrier } from './eventTransportLatencyFixture.js';

function delta(text: string) {
  return { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } };
}

// 一批内只发增量。回包、断言和下一批生成都不计入吞吐窗口。
async function batch(arm: Arm, id: string, count: number, gapMs: number) {
  const { carrier, emit, frames, after, stream } = arm;
  const texts = Array.from({ length: count }, (_, i) => `${id}/${i}:`.padEnd(1024, '.'));
  const script = texts.map(text => ({ kind: 'message' as const, data: delta(text) }));
  const sent = new Float64Array(count);
  let peakPending = 0;
  for (let i = 0; i < count; i++) {
    if (i && gapMs) await wait(gapMs);
    peakPending = Math.max(peakPending, i + 1 - frames.length);
    sent[i] = performance.now();
    emit(script[i]);
  }
  await arm.flush();
  const label = carrier + ' ' + id;
  expect(stream.seq - after.seq, label + ' Session 丢帧或重复发布').toBe(count);
  expect(frames.length, label + ' Bridge 排空后仍有积压、丢帧或重复').toBe(count);
  const times = frames.map(({ at, msg }, i) => {
    const where = label + ' 第 ' + (i + 1) + ' 帧';
    if (msg.t !== 'event' || msg.sessionId !== arm.sessionId) throw new Error(where + ' 类型或会话错误');
    if (msg.epoch !== after.epoch || msg.seq !== after.seq + i + 1) throw new Error(where + ' epoch/seq 不连续');
    const part = assistantText(msg.e);
    if (!part?.delta || !part.text || Buffer.byteLength(part.text) !== 1024
        || JSON.stringify(msg.e) !== JSON.stringify(delta(texts[i]))) throw new Error(where + ' 内容或顺序错误');
    if (at < sent[i] || !Number.isFinite(at - sent[i])) throw new Error(where + ' 时间戳无效');
    return at - sent[i];
  });
  const elapsedMs = frames[count - 1].at - sent[0];
  after.seq += count;
  frames.length = 0;
  return { times, elapsedMs, peakPending };
}

function percentiles(values: number[]) {
  const sorted = values.slice().sort((a, b) => a - b);
  const rank = (p: number) => sorted[Math.ceil(sorted.length * p) - 1];
  return { p50: rank(0.5), p95: rank(0.95), p99: rank(0.99) };
}

async function sample(arms: Record<Carrier, Arm>, mode: 'normal' | 'burst', large: boolean) {
  const gapMs = mode === 'normal' ? 4 : 0;
  const count = mode === 'normal' ? (large ? 32 : 4) : (large ? 320 : 64);
  const warmup = 3, rounds = large ? 36 : 6;
  const bucket = () => ({ times: [] as number[], elapsedMs: 0, peakPending: 0 });
  const samples = { direct: bucket(), duplex: bucket(), websocket: bucket() };
  for (let r = 0; r < warmup + rounds; r++) {
    // 循环移位并交替反向，每六轮跑全三组的六种相对顺序。
    const order = carriers.map((_, i) => carriers[(r + i) % carriers.length]);
    if (r % 2) order.reverse();
    for (const carrier of order) {
      const result = await batch(arms[carrier], (large ? 'large/' : 'smoke/') + mode + '/' + r, count, gapMs);
      if (r < warmup) continue;
      const target = samples[carrier];
      target.times.push(...result.times);
      target.elapsedMs += result.elapsedMs;
      target.peakPending = Math.max(target.peakPending, result.peakPending);
    }
  }
  function summarize({ times, elapsedMs, peakPending }: ReturnType<typeof bucket>) {
    expect(times).toHaveLength(count * rounds);
    // 每组按同一批号和帧号收齐后才追加，保留逐对有符号差，不能先取分位再相减。
    const paired = times.map((ms, i) => ms - samples.direct.times[i]);
    return { ms: percentiles(times), extraMs: percentiles(paired), eventsPerSec: times.length * 1000 / elapsedMs, peakPending };
  }
  return { mode, gapMs, count, warmup, rounds, n: count * rounds,
    direct: summarize(samples.direct), duplex: summarize(samples.duplex), websocket: summarize(samples.websocket) };
}

const perf = process.env.COSYEE_EVENT_LATENCY_PERF;

function hostTime() {
  const processors = cpus();
  let idle = 0, total = 0;
  for (const { times } of processors) {
    idle += times.idle;
    total += times.idle + times.user + times.nice + times.sys + times.irq;
  }
  return { idle, total, model: processors[0]?.model.trim(), logicalCpus: processors.length };
}

async function benchmark(large: boolean) {
  const before = large || perf === 'smoke' ? hostTime() : undefined;
  const start = performance.now(), cpu = process.cpuUsage(), rss = process.memoryUsage().rss;
  const { port, results } = await withTransports(async arms => ({
    port: arms.websocket.ws!.port,
    results: [await sample(arms, 'normal', large), await sample(arms, 'burst', large)],
  }));
  if (before) {
    const used = process.cpuUsage(cpu), after = hostTime();
    const total = after.total - before.total;
    const report = { large, node: process.version, platform: process.platform, arch: process.arch,
      cpu: before.model, logicalCpus: before.logicalCpus, freeMiB: freemem() / 2 ** 20,
      busyPct: total > 0 ? 100 * (1 - (after.idle - before.idle) / total) : null,
      rssMiB: [rss, process.memoryUsage().rss].map(n => n / 2 ** 20), cpuMs: (used.user + used.system) / 1000,
      elapsedMs: performance.now() - start, closedPort: port, results };
    console.info('[event-latency]', JSON.stringify(report, (_, v) => typeof v === 'number' ? +v.toFixed(4) : v));
  }
  if (large) {
    for (const result of results) {
      for (const carrier of ['duplex', 'websocket'] as const) {
        expect(result[carrier].extraMs.p95, result.mode + ' ' + carrier + ' 逐对额外延时').toBeLessThanOrEqual(50);
      }
    }
  }
}

it('直连、Link Duplex 和回环 WebSocket 经 Session 到 Bridge 的正常与突发增量逐帧配对', () => benchmark(false));
if (perf === '1') it('大样本配对额外 P95 ≤ 50 ms', () => benchmark(true), 120_000);

it('Duplex 原样重放同一 Link 序号，Session 和 Bridge 都只接收一次', async () => {
  await withTransports(async ({ duplex }) => {
    const socket = duplex.memory!.sockets[0];
    let packet: Buffer | undefined;
    const capture = (chunk: Buffer) => { if (chunk.includes('replay/0:')) packet = chunk; };
    socket.on('data', capture);
    try { await batch(duplex, 'replay', 1, 0); }
    finally { socket.off('data', capture); }
    if (!packet || packet.readUInt32BE() + 4 !== packet.length) throw new Error('未截获完整增量帧');
    socket.push(packet);
    await duplex.flush();
    expect(duplex.stream.seq, 'Link 重放产生了新序号').toBe(duplex.after.seq);
    expect(duplex.frames).toHaveLength(0);
  });
});

it('采样抛错仍释放两对 Link、Duplex 和临时监听', async () => {
  let ws!: NonNullable<Arm['ws']>, memory!: NonNullable<Arm['memory']>;
  const failure = new Error('终止采样');
  await expect(withTransports(async arms => {
    ws = arms.websocket.ws!;
    memory = arms.duplex.memory!;
    expect(ws.listener.clients.size).toBe(1);
    expect(memory.sockets).toHaveLength(1);
    throw failure;
  })).rejects.toBe(failure);
  expect([ws.client, ws.server, memory.client, memory.server].map(link => link.state)).toEqual(Array(4).fill('closed'));
  expect(memory.sockets).toHaveLength(0);
  expect(ws.listener.address()).toBeNull();
});
