import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { LedgerRequest } from '../ledger/sink.js';
import { Metrics, Store } from '../storage/v1/index.ts';
import { createIntake } from './intake.ts';
import { Ledger, read } from './ledger.ts';
import { createOutbox, openIntakeDatabase } from './outbox.ts';
import { price } from './pricing.ts';

export const at = Date.now() - 3600_000;

export function row(patch: Partial<LedgerRequest> = {}): LedgerRequest {
  return {
    backend: 'claude', id: 'm1', at, account: 'default', accountKind: 'subscription', session: 's1', layer: 'main',
    agent: null, toolUseId: null, model: 'claude-opus-5-5', effort: 'high',
    input: 10, create5m: 20, create1h: 30, read: 40, output: 50, reasoning: 6,
    fast: false, usGeo: false, estimated: false, ...patch,
  };
}

/** 固定种子的随机数，失败可重现。 */
export function random(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(list: readonly T[]) => list[Math.floor(next() * list.length)] };
}

export async function until(done: () => unknown, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(10)) if (await done()) return;
  throw new Error('timeout');
}

/** 不经宿主直接打开入口与账本，便于注入故障。down 为真时热库拒绝写入。 */
export async function openBooks(dir: string, options: { now?: () => number } = {}) {
  const fault = { down: false };
  const stores: Store[] = [];
  async function open(name: string) {
    const store = new Store(new Metrics());
    await store.open(join(dir, `${name}.db`), 1);
    stores.push(store);
    return store;
  }
  const hot = await open('hot'), summary = await open('summary');
  const write = hot.write.bind(hot);
  hot.write = async (...input) => fault.down ? { status: 'closed', rows: [] } : write(...input);
  const ledger = new Ledger({ hot, summary, cold: async () => { throw new Error('不应访问冷库'); } }, price);
  await ledger.start();
  const shared = openIntakeDatabase(join(dir, 'intake.db'));
  const outbox = createOutbox(shared);
  const intake = createIntake({ ledger, outbox, now: options.now });
  return {
    fault, ledger, shared, outbox, intake, hot, summary,
    facts: () => read(summary, 'SELECT * FROM facts ORDER BY backend,id'),
    async settled() {
      await until(async () => !intake.busy() && !(await ledger.queue.backlog()).pending
        && !(await read(hot, 'SELECT 1 FROM pending LIMIT 1')).length);
    },
    async close() {
      await intake.stop();
      shared.db.close();
      await ledger.stop();
      for (const store of stores) await store.close();
    },
  };
}
