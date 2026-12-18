import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { cpus, freemem, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, it } from 'vitest';
import type { EngineAdapter } from '../contract.js';
import { EngineSocketBridge } from '../consumers/bridge.js';
import { MainSessions, type MainOptions } from '../consumers/main.js';
import { fakeAdapter } from './fake-adapter.js';
import { createHostTestRegistry, type HostTestOptions } from './testing.js';

// server 的 isolate-home 按测试文件创建、回收目录。每个对照组单独建库，不复用驱动或订阅。
export function databaseFile() {
  const root = process.env.COSYEE_HOME;
  if (!root || !basename(root).startsWith('cosyee-') || dirname(realpathSync(root)) !== realpathSync(tmpdir())) {
    throw new Error('交付测试需要临时目录内独立的 COSYEE_HOME');
  }
  return join(root, `delivery-${randomUUID()}.sqlite`);
}

const cleanups = new Set<() => Promise<void>>();
afterEach(async () => { await Promise.all(Array.from(cleanups, (cleanup) => cleanup())); });

export function deliveryFixture(options: Pick<HostTestOptions, 'eventLimit' | 'byteLimit' | 'onEvent'> & {
  adapter?: EngineAdapter; mainOptions?: MainOptions;
} = {}) {
  const { adapter = fakeAdapter().adapter, mainOptions, ...limits } = options;
  const database = databaseFile();
  const cwd = dirname(database);
  const registry = createHostTestRegistry([adapter], { database, workRoot: cwd, ...limits });
  const sessions = new MainSessions(registry, () => mainOptions ?? {});
  const bridge = new EngineSocketBridge(sessions, { defaultType: adapter.type });
  async function dispose() {
    if (!cleanups.delete(dispose)) return;
    bridge.dispose();
    try { await sessions.dispose(); } finally { await registry.dispose(); }
  }
  cleanups.add(dispose);
  async function open(sessionId = 'delivery') {
    const main = await sessions.open({ type: adapter.type, cwd, sessionId, model: 'one' });
    return { main, session: await registry.session(main.id) };
  }
  return { cwd, database, registry, sessions, bridge, open, dispose };
}

export function delta(text: string) {
  return { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } };
}

export function percentiles(values: number[]) {
  const sorted = values.slice().sort((a, b) => a - b);
  const rank = (p: number) => sorted[Math.ceil(values.length * p) - 1];
  return { p50: rank(0.5), p95: rank(0.95) };
}

function cpuTime() {
  let idle = 0, total = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    total += times.idle + times.user + times.nice + times.sys + times.irq;
  }
  return { idle, total };
}

// 小样本只验语义。独占窗口显式增加压力用例，普通 CI 不跳过、不按墙钟判红。
export function workload<T extends object>(name: string, run: (large: boolean) => Promise<T>, verify?: (data: T) => void) {
  const mode = process.env.COSYEE_DELIVERY_PERF;
  async function sample(large: boolean) {
    if (!large && mode !== 'smoke') { await run(false); return; }
    const before = cpuTime();
    const start = performance.now();
    const result = await run(large);
    const elapsedMs = performance.now() - start;
    const after = cpuTime();
    const total = after.total - before.total;
    const busyPct = total > 0 ? Math.round(100 * (1 - (after.idle - before.idle) / total)) : null;
    const report = { name, large, node: process.version, platform: process.platform,
      arch: process.arch, cpus: cpus().length, busyPct, freeMiB: Math.round(freemem() / 2 ** 20), elapsedMs, ...result };
    console.info('[delivery]', JSON.stringify(report, (_, v) => typeof v === 'number' ? Number(v.toFixed(4)) : v));
    if (large) verify?.(result);
  }
  it(name, () => sample(false));
  if (mode === '1') it('独占实测 ' + name, () => sample(true), 120_000);
}
