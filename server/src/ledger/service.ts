// 订阅用量账本：对外服务入口（串联 SQLite 存储 + 窗口计算）。
import {
  costTotal,
  requestCost,
  type LedgerBackend,
  type LedgerSummary,
  type LedgerSummaryRange,
  type LedgerWindowDetail,
  type LedgerWindowKind,
  type LedgerWindowList,
  type PriceTable,
  type SessionAccountUsageSegment,
} from '@cosyee/shared';
import type { AccountSwitchLogEntry } from '../accounts/switchLog.js';
import {
  accountNames, createSummary, emptyUsageTotals, formatLocalDay, windowDetail, windowRanges, windowSummaries,
} from './compute.js';
import type { LedgerRequest, LedgerSink } from './sink.js';
import { LedgerStore } from './store.js';
import { RETENTION_MS } from './rows.js';
import { EXTERNAL_TOLERANCE_MS, parseWindowId, sliceWindowShells, windowRequestBackends } from './windows.js';

export interface LedgerServiceOptions {
  onCommitted?: (row: LedgerRequest) => void;
  /** SQLite 文件路径（默认 ~/.cosyee/usage-ledger.sqlite；测试可传 ':memory:'） */
  path?: string;
  /** 获取当前有效价格表 */
  prices: () => PriceTable;
  /** 查询账号显示名；查不到返回 null */
  accountInfo: (backend: LedgerBackend, account: string) => { name: string | null } | null;
  /** 时间源（测试可注入） */
  now?: () => number;
}

export interface LedgerWindowFilter {
  backend?: LedgerBackend;
  account?: string;
  kind?: LedgerWindowKind;
}

export interface LedgerService {
  sink: LedgerSink;
  flush?(): void;
  requestsAfter?: LedgerStore['requestsAfter'];
  list(filter?: LedgerWindowFilter): LedgerWindowList;
  detail(id: string): LedgerWindowDetail | null;
  summary(range: LedgerSummaryRange): LedgerSummary;
  sessionRequests(sessionId: string): LedgerRequest[];
  enabled(): boolean;
  close(): void;
}

/** 按时间顺序将单会话的账本请求与账号切换日志合并为按账号连续分段（切换事件处开新段并附 switch 信息） */
export function buildAccountUsageSegments(
  requests: readonly LedgerRequest[],
  switches: readonly AccountSwitchLogEntry[],
  prices: PriceTable,
): SessionAccountUsageSegment[] {
  // 只算主会话自己的请求：委派 / 翻译 / 邮件整理记在独立账号或后台，混进来会把轨迹切成碎段
  const reqs = requests
    .filter((r) => r.layer === 'main' || r.layer === 'native' || r.layer === 'internal')
    .sort((a, b) => a.at - b.at);
  const sws = switches.slice().sort((a, b) => a.at - b.at);
  const segments: SessionAccountUsageSegment[] = [];
  let segmentBackend: LedgerBackend | undefined;

  const openSwitch = (sw: AccountSwitchLogEntry) => {
    // 切换日志只有账号 id，新段的后端由首条请求确定。
    segmentBackend = undefined;
    const prev = segments[segments.length - 1];
    if (prev) prev.to = sw.at;
    segments.push({
      account: sw.to,
      from: sw.at,
      to: null,
      tokens: 0,
      cost: 0,
      switch: { forced: sw.forced },
    });
  };

  let si = 0;
  for (const r of reqs) {
    while (si < sws.length && (sws[si]!.at < r.at || (sws[si]!.at === r.at && sws[si]!.to === r.account))) {
      openSwitch(sws[si++]!);
    }
    const tokens =
      Math.max(0, r.input) +
      Math.max(0, r.create5m) +
      Math.max(0, r.create1h) +
      Math.max(0, r.read) +
      Math.max(0, r.output);
    const parts = (r.credits ?? 0) > 0
      ? null
      : requestCost(prices, {
          model: r.model ?? undefined,
          input: r.input,
          create: r.create5m + r.create1h,
          create1h: r.create1h,
          read: r.read,
          output: r.output,
          fast: r.fast,
          usGeo: r.usGeo,
        });
    const cost = parts ? costTotal(parts) : 0;

    let cur = segments[segments.length - 1];
    if (!cur || cur.account !== r.account || (segmentBackend !== undefined && segmentBackend !== r.backend)) {
      if (cur) cur.to = r.at;
      cur = {
        account: r.account,
        from: r.at,
        to: null,
        tokens: 0,
        cost: 0,
      };
      segments.push(cur);
    }
    segmentBackend = r.backend;
    cur.tokens += tokens;
    cur.cost = Math.round((cur.cost + cost) * 1e8) / 1e8;
  }

  while (si < sws.length) {
    openSwitch(sws[si++]!);
  }

  return segments;
}

export function createLedger(opts: LedgerServiceOptions): LedgerService {
  const now = opts.now ?? Date.now;
  const store = new LedgerStore({ path: opts.path, now, onCommitted: opts.onCommitted });

  const summaryCache = new Map<
    LedgerSummaryRange,
    { at: number; writeSeq: number; dayKey: string; result: LedgerSummary }
  >();
  const SUMMARY_CACHE_TTL_MS = 5_000;

  return {
    sink: store,
    flush: () => store.flush(),
    ...(opts.onCommitted ? { requestsAfter: (after, limit) => store.requestsAfter(after, limit) } : {}),

    enabled(): boolean {
      return store.enabled();
    },

    list(filter: LedgerWindowFilter = {}): LedgerWindowList {
      if (!store.enabled()) return { windows: [], enabled: false };
      const currentNow = now();
      const sinceAt = currentNow - RETENTION_MS;
      const snapshots = store.querySnapshots({
        backend: filter.backend,
        account: filter.account,
        kind: filter.kind,
        sinceAt,
      });
      if (!store.enabled()) return { windows: [], enabled: false };
      if (snapshots.length === 0) return { windows: [], enabled: true };

      const shells = sliceWindowShells(snapshots);
      if (shells.length === 0) return { windows: [], enabled: true };

      const ranges = windowRanges(shells, currentNow);

      const requestsByAccount = new Map<string, LedgerRequest[]>();
      for (const [key, r] of ranges) {
        requestsByAccount.set(
          key,
          store.queryRequests({
            backend: r.backend,
            account: r.account,
            sinceAt: r.minAt,
            untilAt: r.maxAt,
          }),
        );
      }

      const windows = windowSummaries(shells, requestsByAccount, opts.prices(), currentNow, accountNames(opts.accountInfo));

      return { windows, enabled: store.enabled() };
    },

    detail(id: string): LedgerWindowDetail | null {
      if (!store.enabled()) return null;
      const parsed = parseWindowId(id);
      if (!parsed) return null;

      const currentNow = now();
      const sinceAt = currentNow - RETENTION_MS;
      const snapshots = store.querySnapshots({
        backend: parsed.backend,
        account: parsed.account,
        kind: parsed.kind,
        group: parsed.group,
        sinceAt,
      });
      if (snapshots.length === 0) return null;

      const shells = sliceWindowShells(snapshots);
      const shell = shells.find((sh) => sh.id === id);
      if (!shell) return null;

      const requests = windowRequestBackends(shell)
        .flatMap((backend) =>
          store.queryRequests({
            backend,
            account: shell.account,
            sinceAt: shell.start - EXTERNAL_TOLERANCE_MS,
            untilAt: Math.min(shell.end, currentNow) + EXTERNAL_TOLERANCE_MS,
          }),
        );

      return windowDetail(shell, requests, opts.prices(), currentNow, accountNames(opts.accountInfo));
    },

    summary(range: LedgerSummaryRange): LedgerSummary {
      const emptyDisabled = (): LedgerSummary => ({
        enabled: false,
        range,
        sinceAt: 0,
        untilAt: 0,
        totals: emptyUsageTotals(),
        daily: [],
        tree: [],
      });
      if (!store.enabled()) return emptyDisabled();

      const untilAt = now();
      const todayKey = formatLocalDay(new Date(untilAt));
      const seq = store.writeSeq();
      const hit = summaryCache.get(range);
      if (hit && hit.writeSeq === seq && hit.dayKey === todayKey && untilAt >= hit.at && untilAt - hit.at < SUMMARY_CACHE_TTL_MS) {
        return hit.result;
      }

      const summary = createSummary(range, untilAt, opts.prices(), accountNames(opts.accountInfo));
      const requests = store.queryRequests({ sinceAt: summary.sinceAt, untilAt });
      if (!store.enabled()) return emptyDisabled();

      for (const r of requests) summary.add(r);
      const result = summary.finish(store.enabled());
      summaryCache.set(range, { at: untilAt, writeSeq: seq, dayKey: todayKey, result });
      return result;
    },

    sessionRequests(sessionId: string): LedgerRequest[] {
      if (!store.enabled()) return [];
      return store.queryRequests({ session: sessionId });
    },

    close(): void {
      store.close();
    },
  };
}
