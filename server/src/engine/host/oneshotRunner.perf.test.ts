// 性能实测：warm 命中的首增量延迟 vs 直接 oneShot 基线，同时记录 warm:false 冷启动。
// 计时口径：调用 translate()/oneShot() 前的 performance.now() 到首个非空 onDelta 的 performance.now()。
// 每轮都用同一种 createMockFixture 剧本（text 译文 + end），N=40，P50/P95 用 nearest-rank。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AuxiliaryTranslateConfig, SubagentRoute } from '@cosyee/shared';
import { createMockFixture } from '../testing/mock-engine.js';
import { oneShot } from '../consumers/oneshot.js';
import { TranslateEngine } from '../../translate/engine.js';
import { translateSystemPromptHot, translateUserMessage } from '../../translate/prompt.js';
import { createEngineRunnerFactory } from './oneshotRunner.js';

const N = 40;
const SCRIPT = [{ kind: 'text', text: '译文' }, { kind: 'end' }] as const;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempCwd() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oneshot-perf-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function tick(ms = 1) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function waitFor(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await tick();
  }
  throw new Error('等待超时');
}

function percentile(samples: readonly number[], p: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1))]!;
}

function stats(samples: readonly number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const round = (n: number) => Math.round(n * 1000) / 1000;
  return {
    n: samples.length,
    min: round(sorted[0]!),
    p50: round(percentile(samples, 0.5)),
    p95: round(percentile(samples, 0.95)),
    max: round(sorted[sorted.length - 1]!),
    mean: round(samples.reduce((a, b) => a + b, 0) / samples.length),
  };
}

const route = (backend: string): SubagentRoute =>
  ({ backend, model: 'small', effort: null }) as unknown as SubagentRoute;

function cfg(r: SubagentRoute, warm: boolean): AuxiliaryTranslateConfig {
  return { route: r, warm, target: 'zh', alt: 'en' } as unknown as AuxiliaryTranslateConfig;
}

async function measureBaseline(cwd: string): Promise<number[]> {
  const f = createMockFixture();
  const samples: number[] = [];
  try {
    for (let i = 0; i < N; i++) {
      f.script([...SCRIPT]);
      let first: number | null = null;
      const t0 = performance.now();
      const out = await oneShot(f.registry, {
        cwd,
        systemPrompt: translateSystemPromptHot(),
        content: [{ type: 'text', text: translateUserMessage('zh', '原文') }],
        routes: [{ type: f.type, accountId: 'first', model: 'small' }],
        onDelta: (d) => { if (d && first === null) first = performance.now(); },
      });
      expect(out.text).toBe('译文');
      if (first === null) throw new Error('基线没有收到非空增量');
      samples.push(first - t0);
    }
    return samples;
  } finally {
    await f.dispose();
  }
}

async function measureEngine(cwd: string, warm: boolean): Promise<number[]> {
  const f = createMockFixture();
  const engine = new TranslateEngine({
    factory: createEngineRunnerFactory({ registry: f.registry, cwd }),
    log: () => {},
  });
  const samples: number[] = [];
  try {
    engine.applyConfig(cfg(route(f.type), warm));
    if (warm) await waitFor(() => engine.state().status === 'ready');
    for (let i = 0; i < N; i++) {
      f.script([...SCRIPT]);
      let first: number | null = null;
      const t0 = performance.now();
      const out = await engine.translate({
        lang: 'zh', text: '原文', signal: new AbortController().signal,
        onDelta: (d) => { if (d && first === null) first = performance.now(); },
      });
      expect(out.text).toBe('译文');
      if (first === null) throw new Error('翻译没有收到非空增量');
      samples.push(first - t0);
      if (warm) await waitFor(() => engine.state().status === 'ready');
    }
    return samples;
  } finally {
    engine.dispose();
    await tick(5);
    await f.dispose();
  }
}

function machineInfo() {
  const total = os.totalmem();
  const free = os.freemem();
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpus: os.cpus().length,
    loadavg1m5m15m: os.loadavg().map((n) => Math.round(n * 100) / 100),
    loadavgNote: process.platform === 'win32' ? 'Windows 下 os.loadavg() 固定返回 [0,0,0]，仅供参考' : undefined,
    freeMemGB: Math.round((free / 1024 ** 3) * 100) / 100,
    totalMemGB: Math.round((total / 1024 ** 3) * 100) / 100,
  };
}

describe('host/oneshotRunner 性能实测', () => {
  it('warm 命中的首增量延迟相对 oneShot 基线不增加超过 50ms', async () => {
    const cwd = tempCwd();
    const env = machineInfo();
    const baseline = stats(await measureBaseline(cwd));
    const hit = stats(await measureEngine(cwd, true));
    const cold = stats(await measureEngine(cwd, false));
    const report = {
      method: 'performance.now(): 调用 translate()/oneShot() 前 → 首个非空 onDelta；每轮一个 createMockFixture 剧本 [text 译文, end]',
      sampleCount: N,
      percentile: 'nearest-rank: sorted[ceil(p*n)-1]',
      baseline,
      warmHit: hit,
      warmFalse: cold,
      deltaP95Ms: Math.round((hit.p95 - baseline.p95) * 1000) / 1000,
      deltaP50Ms: Math.round((hit.p50 - baseline.p50) * 1000) / 1000,
      env,
    };
    console.log(`[oneshot-perf] ${JSON.stringify(report)}`);
    expect(baseline.n).toBe(N);
    expect(hit.n).toBe(N);
    expect(cold.n).toBe(N);
    expect(hit.p50 - baseline.p50).toBeLessThanOrEqual(50);
    expect(hit.p95 - baseline.p95).toBeLessThanOrEqual(50);
  }, 60_000);
});
