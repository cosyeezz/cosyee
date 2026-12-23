import type {
  LedgerBackend,
  LedgerSummary,
  LedgerSummaryRange,
  LedgerWindowDetail,
  LedgerWindowKind,
  LedgerWindowList,
  PriceTable,
} from '@cosyee/shared';
import {
  accountNames,
  createSummary,
  windowDetail,
  windowRanges,
  windowSummaries,
} from '../ledger/compute.js';
import type { LedgerRequest, LedgerSink } from '../ledger/sink.js';
import {
  EXTERNAL_TOLERANCE_MS,
  parseWindowId,
  sliceWindowShells,
  windowRequestBackends,
} from '../ledger/windows.js';
import { LegacyFixture } from './legacy.fixture.ts';

const RETENTION_MS = 180 * 24 * 3600_000;

export interface ReferenceLedgerOptions {
  path: string;
  prices: () => PriceTable;
  accountInfo: (backend: LedgerBackend, account: string) => { name: string | null } | null;
  now?: () => number;
}

export interface ReferenceWindowFilter {
  backend?: LedgerBackend;
  account?: string;
  kind?: LedgerWindowKind;
}

export interface ReferenceLedger {
  sink: LedgerSink;
  flush(): void;
  list(filter?: ReferenceWindowFilter): LedgerWindowList;
  detail(id: string): LedgerWindowDetail | null;
  summary(range: LedgerSummaryRange): LedgerSummary;
  sessionRequests(sessionId: string): LedgerRequest[];
  close(): void;
}

/** 独立旧账本参考读取器：基于 LegacyFixture 最小存储与 ledger/compute、windows 纯函数提供对照结果。 */
export function createReferenceLedger(opts: ReferenceLedgerOptions): ReferenceLedger {
  const now = opts.now ?? Date.now;
  const store = new LegacyFixture({ path: opts.path, now });
  const sink: LedgerSink = {
    record: (r) => store.record(r),
    snapshot: (s) => store.snapshot(s),
  };

  return {
    sink,
    flush(): void {
      store.flush();
    },

    list(filter: ReferenceWindowFilter = {}): LedgerWindowList {
      store.flush();
      const currentNow = now();
      const sinceAt = currentNow - RETENTION_MS;
      const snapshots = store.querySnapshots({
        backend: filter.backend,
        account: filter.account,
        kind: filter.kind,
        sinceAt,
      });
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
      return { windows, enabled: true };
    },

    detail(id: string): LedgerWindowDetail | null {
      store.flush();
      const parsed = parseWindowId(id);
      if (!parsed) return null;

      const currentNow = now();
      const sinceAt = currentNow - RETENTION_MS;
      const snapshots = store
        .querySnapshots({
          backend: parsed.backend,
          account: parsed.account,
          kind: parsed.kind,
          sinceAt,
        })
        .filter((s) => s.group === parsed.group);
      if (snapshots.length === 0) return null;

      const shells = sliceWindowShells(snapshots);
      const shell = shells.find((sh) => sh.id === id);
      if (!shell) return null;

      const requests = windowRequestBackends(shell).flatMap((backend) =>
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
      store.flush();
      const untilAt = now();
      const summary = createSummary(range, untilAt, opts.prices(), accountNames(opts.accountInfo));
      const requests = store.queryRequests({ sinceAt: summary.sinceAt, untilAt });
      for (const r of requests) summary.add(r);
      return summary.finish(true);
    },

    sessionRequests(sessionId: string): LedgerRequest[] {
      store.flush();
      return store.queryRequests({ session: sessionId });
    },

    close(): void {
      store.close();
    },
  };
}
