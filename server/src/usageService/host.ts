import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { LedgerBackend, PriceTable } from '@cosyee/shared';
import { Denied, type Query } from '../../../web/src/usageService/port.ts';
import { acquireLock } from '../egress/lock.js';
import { createUsageLedger, type UsageIssue, type UsageLedgerOptions } from '../engine/host/usageLedger.js';
import { UsageLedgerIndex } from '../engine/host/usageLedgerIndex.js';
import { recordActivity } from '../ledger/collect/common.js';
import { Partitions, Storage } from '../storage/v1/index.ts';
import { createCopyArchive } from './copyArchive.ts';
import { createIntake } from './intake.ts';
import { Ledger } from './ledger.ts';
import { createLegacySink } from './legacySink.ts';
import { createMigration } from './migration.ts';
import { createOutbox, openIntakeDatabase } from './outbox.ts';
import { createPricer, price } from './pricing.ts';
import { createReader, type ReaderOptions } from './reader.ts';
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

interface HostOptions { dir: string; price?: () => PriceTable; now?: () => number }

/** 新账本本体：存储、受理、汇总、冷复制和查询。stop 时先停 attach 进来的使用者。 */
async function openLedger(o: HostOptions, reserve = 0) {
  const storage = new Storage(o.dir, 1, undefined, { usage: reserve });
  storage.register('summary');
  const lock = await acquireLock(path.join(o.dir, 'instance.lock'), 'usage-v2');
  let partitions: Partitions | undefined;
  let ledger: Ledger | undefined;
  let copy: ReturnType<typeof createCopyArchive> | undefined;
  const attached: (() => unknown)[] = [];
  let closing: Promise<void> | undefined;
  async function close() {
    for (const step of [...attached.reverse(), () => copy?.stop(), () => ledger?.stop(),
      () => partitions?.close(), () => storage.close(), () => lock.release()]) {
      try { await step(); }
      catch (error) { console.warn('[usage-v2] 关闭失败', error); }
    }
  }
  const stop = () => closing ??= close();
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
  } catch (error) {
    await stop();
    throw error;
  }
  const books = ledger, copying = copy;
  const revision = randomUUID();
  const port = createUsagePort(books, async () => ({
    revision, monitor: true, export: true,
    allows: x => x.machine === 'local', scope: f => f.machine === 'local',
  }));
  return {
    ledger: books,
    stop,
    /** 越晚加入的越先停。 */
    attach(release: () => unknown) { attached.push(release); },
    status: () => ({ enabled: true, machine: 'local', failure: books.failure ?? null, copy: copying.stats() }),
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
              : { ...page, archiveBacklog: await copying.pending() });
        return { code: 200, data };
      } catch (error) {
        return { code: error instanceof Denied ? 400 : 503 };
      }
    },
  };
}

export type UsageHost = Awaited<ReturnType<typeof openUsageHost>>;

/** 旧账本为准时的镜像方式，随旧引擎一起删除。 */
export async function openUsageHost(o: HostOptions) {
  const core = await openLedger(o);
  const mirror = createLegacySink(core.ledger, { checkpoint: path.join(o.dir, 'mirror.json'), now: o.now });
  core.attach(mirror.stop);
  return {
    record: mirror.record,
    backfill: mirror.backfill,
    status: () => ({ ...core.status(), mirror: mirror.stats() }),
    request: core.request,
    stop: core.stop,
  };
}

export type OfficialUsageHost = Awaited<ReturnType<typeof openOfficialUsageHost>>;
type EngineOptions = Pick<UsageLedgerOptions, 'registry' | 'accountKind' | 'metadata' | 'skip'>
  & { onIssue?: UsageLedgerOptions['onIssue'] };

/** 新账本为准：所有用量和额度快照直接写这里，不经过旧账本。 */
export async function openOfficialUsageHost(o: HostOptions & {
  /** 自动迁入入口在写完成标记前核对；原入口仍由手动切换流程核对。 */
  verifyImport?: boolean;
  price: () => PriceTable;
  accountInfo?: (backend: LedgerBackend, account: string) => { name: string | null } | null;
}) {
  // 预留用量库的写入日志，每次落盘不用再扩文件。
  const core = await openLedger(o, 64 << 20);
  const { ledger } = core;
  try {
    const shared = openIntakeDatabase(path.join(o.dir, 'intake.db'));
    core.attach(() => shared.db.close());
    const intake = createIntake({ ledger, outbox: createOutbox(shared), now: o.now });
    core.attach(intake.stop);
    const migration = createMigration({ ledger, intake, marker: path.join(o.dir, 'import.json'), verify: o.verifyImport });
    const importing = new AbortController();
    core.attach(() => importing.abort());
    const reader: ReaderOptions = { prices: o.price, accountInfo: o.accountInfo ?? (() => null), now: o.now };
    const issues: Partial<Record<UsageIssue, number>> = {};
    intake.start();
    return {
      /** 直接交给 setLedgerSink：委派、标题、翻译、邮件等一次性调用和额度快照。 */
      sink: intake.sink,
      /** 引擎事件的记账消费者，onEvent 传给 RuntimeRegistry。每个注册中心建一个。 */
      engine(options: EngineOptions) {
        const consumer = createUsageLedger({
          ...options,
          index: new UsageLedgerIndex(shared, { now: o.now }),
          atomic: shared.atomic,
          // 新账本按请求号永久防重，不需要旧账本证明这个号没用过。
          isUnused: () => 'fresh',
          record(request, { final, usd, unknown }) {
            intake.add('request', { ...request, final, usd, unknown });
            recordActivity(request.backend, request.account, request.at);
          },
          onIssue(issue, cursor) {
            issues[issue] = (issues[issue] ?? 0) + 1;
            options.onIssue?.(issue, cursor);
          },
        });
        core.attach(consumer.dispose);
        return consumer;
      },
      reader: createReader(ledger, reader),
      importLegacy: (file: string, signal?: AbortSignal) =>
        migration.importLegacy(file, signal ? AbortSignal.any([signal, importing.signal]) : importing.signal),
      reconcile: (file: string, signal?: AbortSignal) =>
        migration.reconcile(file, signal ? AbortSignal.any([signal, importing.signal]) : importing.signal),
      status: () => ({ ...core.status(), intake: intake.status(), issues: { ...issues }, import: migration.status() }),
      request: core.request,
      stop: core.stop,
    };
  } catch (error) {
    await core.stop();
    throw error;
  }
}
