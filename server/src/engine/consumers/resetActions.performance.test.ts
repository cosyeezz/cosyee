import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { expect, it } from 'vitest';
import type { AccountRef, StopInfo } from '@cosyee/shared';
import { Store } from '../runtime/store.js';
import { ResetActions, suggestAccountFromQuota, type ResetCandidate } from './resetActions.js';
import { RetryPoller } from './retryPoller.js';
import { StopStore } from './stops.js';

const from: AccountRef = { machine: 'local', type: 'unseen', accountId: '0' };
const accounts: ResetCandidate[] = Array.from({ length: 256 }, (_, index) => {
  const ref = { ...from, accountId: String(index) };
  const windows = Array.from({ length: 4 }, (_, w) => ({
    id: String(w), label: '窗口', usedPercent: (index * 17 + w * 7) % 101,
  }));
  return { account: { ref, state: 'ready' }, isApi: index % 8 === 0, quota: { account: ref, windows } };
});

// server.ts:2440 的算法，同一份已投影的有效窗口，不加载生产入口。
function baselinePick() {
  let best: StopInfo['suggest'];
  for (const { account, isApi, missing, quota } of accounts) {
    if (account.ref.accountId === from.accountId || account.state !== 'ready' || missing || isApi) continue;
    if (!quota?.windows.length) continue;
    const maxUsed = Math.max(...quota.windows.map(window => window.usedPercent!));
    const remainPct = Math.max(0, Math.min(100, Math.round(100 - maxUsed)));
    if (remainPct > 0 && (!best || remainPct > best.remainPct)) best = { account: account.ref.accountId, remainPct };
  }
  return best;
}

// 预热三轮，交替先后，耗时只记录。固定数据上比较处理数量和读写上限。
async function measure(name: string, run: (guarded: boolean) => number | Promise<number>) {
  const samples = [[], []] as number[][];
  for (let i = 0; i < 18; i++) {
    for (const index of i % 2 ? [1, 0] : [0, 1]) {
      const ms = await run(index === 1);
      if (i >= 3) samples[index].push(ms);
    }
  }
  const stats = samples.map(values => {
    values.sort((a, b) => a - b);
    return [values[7], values[13]].map(value => value.toFixed(3));
  });
  console.log(name, 'ms [p50, p90]', { baseline: stats[0], guarded: stats[1] });
}

it('缓存建议同负载对照，256 账号 × 4 窗口 × 500 次', async () => {
  const expected = baselinePick()!;
  expect(suggestAccountFromQuota(from, accounts)).toEqual(expected);
  await measure('pick', guarded => {
    let total = 0;
    const start = performance.now();
    for (let i = 0; i < 500; i++) {
      const pick = guarded ? suggestAccountFromQuota(from, accounts) : baselinePick();
      total += pick!.remainPct;
    }
    const elapsed = performance.now() - start;
    expect(total).toBe(500 * expected.remainPct);
    return elapsed;
  });
});

class CountStore extends Store {
  reads = 0;
  writes = 0;
  override readStopRow(id: string) {
    this.reads++;
    return super.readStopRow(id);
  }
  override writeStop(...params: Parameters<Store['writeStop']>) {
    this.writes++;
    return super.writeStop(...params);
  }
}

it('文件 SQLite 1024 个等待会话、128 个到期，同一轮询和发送替身，保护不增加写入', async () => {
  const dir = process.env.COSYEE_HOME!;
  expect(basename(dir)).toMatch(/^cosyee-/);
  const db = new CountStore(join(dir, randomUUID() + '.sqlite'));
  const now = () => 100;
  const stops = new StopStore(db, { now });
  const waiting: StopInfo = { kind: 'rate_limit', state: 'waiting', at: 10, retryAt: 100, attempts: 1,
    cwd: '/work', reason: '额度', account: from.accountId, onReset: 'switch' };
  const binding = { instance: {}, account: from, cwd: '/work' };
  const target = baselinePick()!;
  const config = { model: 'm', effort: 'low' } as const;
  const send = (id: string, account: string) => {
    if (account !== target.account) throw new Error('换号目标不一致');
    stops.set(id, { ...waiting, state: 'retrying', attempts: 2, account, at: now() });
  };
  const unexpected = (): never => { throw new Error('不应调用其它操作'); };
  const actions = new ResetActions({
    stops, now, paused: () => false, idle: () => true, binding: () => binding, isQuotaCompactActive: () => false,
    engineStatus: () => 'registered', accounts: () => accounts, defaultConfig: () => config,
    switchSessionAccount(id, account, _options, guard) {
      if (guard.current()) send(id, account);
      return { ok: true };
    },
    handoffSession: unexpected, compact: unexpected, retryOriginal: unexpected,
    validateChoice: unexpected, validateCompact: unexpected, markUnread: unexpected,
  });
  let guarded = false;
  const errors: unknown[] = [];
  const poller = new RetryPoller({
    scheduler: { register: unexpected, unregister: unexpected }, retryPollMs: 0, now,
    shuttingDown: () => false, holding: () => false, draining: () => false,
    stops: {
      *list() { for (const { sessionId, info } of stops.list()) yield { sessionId, stop: info }; },
      get: id => stops.get(id), set: unexpected,
    },
    idle: () => ({ hasBackground: () => false, hasRunningDelegateJobs: () => false, isCompacting: () => false }),
    executeRetry: unexpected, onError: (_id, error) => { errors.push(error); },
    onReset: {
      compact: unexpected, handoff: unexpected,
      switch: async (id, info) => {
        if (guarded) return actions.onReset.switch(id, info);
        send(id, baselinePick()!.account);
      },
    },
  });
  try {
    db.transaction(() => {
      for (let i = 128; i < 1024; i++) stops.set(String(i), { ...waiting, retryAt: 101 });
    });
    await measure('tick', async useGuards => {
      guarded = useGuards;
      db.transaction(() => {
        for (let i = 0; i < 128; i++) stops.set(String(i), waiting);
      });
      db.reads = db.writes = 0;
      const start = performance.now();
      await poller.tick();
      const elapsed = performance.now() - start;
      expect(errors).toEqual([]);
      expect(db.writes).toBe(128);
      // 轮询、分派取身份、过了时钟与宿主回调后的入口复核、取配置后、发送前、收尾写库前，各读一次。
      expect(db.reads).toBe(128 * (guarded ? 6 : 1));
      return elapsed;
    });
  } finally {
    poller.dispose();
    actions.dispose();
    db.close();
  }
});
