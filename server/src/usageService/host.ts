import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { PriceTable } from '@cosyee/shared';
import { Denied, type Query } from '../../../web/src/usageService/port.ts';
import { acquireLock } from '../egress/lock.js';
import { Partitions, Storage } from '../storage/v1/index.ts';
import { createCopyArchive } from './copyArchive.ts';
import { Ledger } from './ledger.ts';
import { createLegacySink } from './legacySink.ts';
import { createPricer, price } from './pricing.ts';
import { createUsagePort } from './view.ts';

function livePrice(table: () => PriceTable): typeof price {
  let last: PriceTable | undefined;
  let estimate = price;
  return event => {
    try {
      const current = table();
      if (last !== current) {
        estimate = createPricer([{ version: `${current.source}:${current.fetchedAt ?? 'builtin'}`, from: 0, models: current.models }]);
        last = current;
      }
      return estimate(event);
    } catch {
      const fallback = price(event);
      return { ...fallback, warnings: [...fallback.warnings, 'builtin-fallback'] };
    }
  };
}

export type UsageHost = Awaited<ReturnType<typeof openUsageHost>>;

export async function openUsageHost(o: { dir: string; price?: () => PriceTable; now?: () => number }) {
  const storage = new Storage(o.dir);
  storage.register('summary');
  const lock = await acquireLock(path.join(o.dir, 'instance.lock'), 'usage-v2');
  let partitions: Partitions | undefined;
  let ledger: Ledger | undefined;
  let copy: ReturnType<typeof createCopyArchive> | undefined;
  let mirror: ReturnType<typeof createLegacySink> | undefined;
  let closing: Promise<void> | undefined;
  async function close() {
    for (const step of [() => mirror?.stop(), () => copy?.stop(), () => ledger?.stop(),
      () => partitions?.close(), () => storage.close(), () => lock.release()]) {
      try { await step(); }
      catch (error) { console.warn('[usage-v2] 关闭失败', error); }
    }
  }
  try {
    await storage.start();
    const hot = storage.store('usage');
    partitions = new Partitions(path.join(o.dir, 'cold'), storage.store('global'));
    await partitions.start();
    ledger = new Ledger({ hot, summary: storage.store('summary'), pool: partitions }, o.price ? livePrice(o.price) : price);
    await ledger.start();
    copy = createCopyArchive({ hot, partitions, now: o.now });
    // 首轮可能涉冷库 I/O，不阻塞 HTTP 监听；stop 会等待正在执行的轮次。
    void copy.start().catch(error => console.warn('[usage-v2] 冷复制启动失败', error));
    mirror = createLegacySink(ledger, { checkpoint: path.join(o.dir, 'mirror.json'), now: o.now });
    const revision = randomUUID();
    const port = createUsagePort(ledger, async () => ({
      revision, monitor: true, export: true,
      allows: x => x.machine === 'local', scope: f => f.machine === 'local',
    }));
    return {
      record: mirror.record,
      backfill: mirror.backfill,
      status: () => ({ enabled: true, machine: 'local', failure: ledger?.failure ?? null,
        mirror: mirror!.stats(), copy: copy!.stats() }),
      async request(op: string, q: Query, id: string, signal: AbortSignal) {
        if (!q?.filter || Object.keys(q).some(k => !['filter', 'page', 'snapshot'].includes(k)) ||
            typeof q.filter.machine !== 'string' || !q.filter.machine.trim() ||
            (q.snapshot !== undefined && typeof q.snapshot !== 'string') ||
            (op === 'detail' && (typeof id !== 'string' || !id))) return { code: 400 };
        if (q.filter.machine !== 'local') return { code: 403 };
        if (closing) return { code: 503 };
        try {
          const data = op === 'detail' ? await port.detail(q, id, signal)
            : op === 'export' ? await port.exportPage(q, signal) : await port.query(q, signal).then(async page => page.archiveBacklog === null ? page
                : { ...page, archiveBacklog: await copy!.pending() });
          return { code: 200, data };
        } catch (error) {
          return { code: error instanceof Denied ? 400 : 503 };
        }
      },
      stop: () => closing ??= close(),
    };
  } catch (error) {
    await close();
    throw error;
  }
}
