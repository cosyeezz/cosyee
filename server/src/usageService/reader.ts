import type {
  LedgerBackend, LedgerSummary, LedgerSummaryRange, LedgerWindowDetail, LedgerWindowList, PriceTable,
} from '@cosyee/shared';
import { accountNames, createSummary, formatLocalDay, windowDetail, windowRanges, windowSummaries } from '../ledger/compute.js';
import type { LedgerWindowFilter } from '../ledger/service.js';
import type { LedgerRequest, LedgerSnapshot } from '../ledger/sink.js';
import { RETENTION_MS, requestFromRow, snapshotFromRow } from '../ledger/store.js';
import { EXTERNAL_TOLERANCE_MS, parseWindowId, sliceWindowShells, windowRequestBackends } from '../ledger/windows.js';
import { safeId } from './event.ts';
import { read, type Ledger } from './ledger.ts';

export interface ReaderOptions {
  prices: () => PriceTable;
  /** 查询账号显示名；查不到返回 null */
  accountInfo: (backend: LedgerBackend, account: string) => { name: string | null } | null;
  now?: () => number;
}
export type UsageReader = ReturnType<typeof createReader>;

const PAGE = 2000;
const named = ['id', 'account', 'session', 'agent', 'toolUseId', 'model', 'effort'] as const;
const SUMMARY_CACHE_TTL_MS = 5000;

/** 额度窗口、总用量和会话轨迹的读取端。公式与旧账本共用，只是数据来自新账本；存储不可用时抛错。 */
export function createReader(ledger: Ledger, o: ReaderOptions) {
  const now = o.now ?? Date.now;
  const cache = new Map<LedgerSummaryRange, { at: number; seq: number; day: string; result: LedgerSummary }>();

  const names = new Map<string, string>();
  /** 账本里只存摘要的标识换回原文。没留原文的（像密钥的）保持摘要。 */
  async function restore(rows: LedgerRequest[]) {
    const wanted = new Set<string>();
    for (const r of rows) for (const field of named) if (r[field]?.startsWith('hashed:') && !names.has(r[field])) wanted.add(r[field]);
    if (wanted.size) {
      if (names.size > 10_000) names.clear();
      for (const { k, raw } of await read(ledger.db.summary, 'SELECT a.* FROM json_each(?) j JOIN alias a ON a.k=j.value',
        JSON.stringify([...wanted]))) names.set(k, raw);
    }
    for (const r of rows) for (const field of named) if (r[field]?.startsWith('hashed:')) r[field] = names.get(r[field]) ?? r[field];
    return rows;
  }

  /** where 里是原文，返回的行也用同一原文。 */
  async function* pages(where: { backend?: LedgerBackend; account?: string; session?: string }, since: number, until?: number) {
    await ledger.factsReady;
    const filter = Object.keys(where).map(name => `${name}=? AND `).join('');
    const values = Object.values(where).map(value => value && safeId(value));
    const range = until === undefined ? '' : ' AND at<=?';
    // 180 天前的旧账本已经清掉，新账本不清但同样不展示。
    let at = Math.trunc(Math.max(since, now() - RETENTION_MS)), row = 0;
    for (;;) {
      const rows = await read(ledger.db.summary, `SELECT rowid AS row,* FROM facts WHERE ${filter}(at,rowid)>(?,?)${range} ORDER BY at,rowid LIMIT ${PAGE}`,
        ...values, at, row, ...(until === undefined ? [] : [Math.trunc(until)]));
      yield restore(rows.map(r => ({ ...requestFromRow(r), ...where })));
      if (rows.length < PAGE) return;
      const last = rows[rows.length - 1];
      at = last.at;
      row = last.row;
    }
  }
  async function requests(where: Parameters<typeof pages>[0], since: number, until?: number) {
    const list: LedgerRequest[] = [];
    for await (const page of pages(where, since, until)) for (const r of page) list.push(r);
    return list;
  }
  async function snapshots(f: LedgerWindowFilter & { group?: string | null }): Promise<LedgerSnapshot[]> {
    const where = ['at>=?'], params: unknown[] = [Math.trunc(now() - RETENTION_MS)];
    for (const name of ['backend', 'account', 'kind'] as const) {
      if (f[name] !== undefined) { where.push(`${name}=?`); params.push(f[name]); }
    }
    if (f.group !== undefined) { where.push('grp IS ?'); params.push(f.group); }
    return (await read(ledger.db.summary, `SELECT * FROM quota WHERE ${where.join(' AND ')} ORDER BY at,rowid`, ...params)).map(snapshotFromRow);
  }

  return {
    async list(filter: LedgerWindowFilter = {}): Promise<LedgerWindowList> {
      const at = now();
      const shells = sliceWindowShells(await snapshots(filter));
      const found = new Map<string, LedgerRequest[]>();
      for (const [key, r] of windowRanges(shells, at)) {
        found.set(key, await requests({ backend: r.backend, account: r.account }, r.minAt, r.maxAt));
      }
      return { windows: windowSummaries(shells, found, o.prices(), at, accountNames(o.accountInfo)), enabled: true };
    },

    async detail(id: string): Promise<LedgerWindowDetail | null> {
      const parsed = parseWindowId(id);
      if (!parsed) return null;
      const at = now();
      const shell = sliceWindowShells(await snapshots(parsed)).find(sh => sh.id === id);
      if (!shell) return null;
      const rows: LedgerRequest[] = [];
      for (const backend of windowRequestBackends(shell)) {
        rows.push(...await requests({ backend, account: shell.account }, shell.start - EXTERNAL_TOLERANCE_MS,
          Math.min(shell.end, at) + EXTERNAL_TOLERANCE_MS));
      }
      return windowDetail(shell, rows, o.prices(), at, accountNames(o.accountInfo));
    },

    async summary(range: LedgerSummaryRange): Promise<LedgerSummary> {
      await ledger.factsReady;
      const at = now(), day = formatLocalDay(new Date(at));
      const [{ seq }] = await read(ledger.db.summary, 'SELECT seq FROM aggregateWatermark');
      const hit = cache.get(range);
      if (hit && hit.seq === seq && hit.day === day && at >= hit.at && at - hit.at < SUMMARY_CACHE_TTL_MS) return hit.result;
      const summary = createSummary(range, at, o.prices(), accountNames(o.accountInfo));
      for await (const page of pages({}, summary.sinceAt, at)) for (const r of page) summary.add(r);
      const result = summary.finish(true);
      cache.set(range, { at, seq, day, result });
      return result;
    },

    sessionRequests: (sessionId: string) => requests({ session: sessionId }, 0),
  };
}
