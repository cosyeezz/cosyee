// 订阅用量账本：对外服务入口（串联 SQLite 存储 + 窗口计算）。
import {
  costTotal,
  requestCost,
  type LedgerBackend,
  type LedgerWindowDetail,
  type LedgerWindowKind,
  type LedgerWindowList,
  type PriceTable,
  type SessionAccountUsageSegment,
} from '@cosyee/shared';
import type { AccountSwitchLogEntry } from '../accounts/switchLog.js';
import type { LedgerRequest, LedgerSink } from './sink.js';
import { LedgerStore, RETENTION_MS } from './store.js';
import {
  EXTERNAL_TOLERANCE_MS,
  buildWindowDetail,
  parseWindowId,
  sliceWindowShells,
  toWindowSummary,
  windowRequestBackends,
} from './windows.js';

export interface LedgerServiceOptions {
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
  list(filter?: LedgerWindowFilter): LedgerWindowList;
  detail(id: string): LedgerWindowDetail | null;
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
  // 只算主会话自己的请求：委派记在父会话名下但用的是委派自己的账号 / 后端，混进来会把轨迹切成碎段
  const reqs = requests.filter((r) => r.backend === 'claude' && r.layer !== 'delegate').sort((a, b) => a.at - b.at);
  const sws = switches.slice().sort((a, b) => a.at - b.at);
  const segments: SessionAccountUsageSegment[] = [];

  const openSwitch = (sw: AccountSwitchLogEntry) => {
    const prev = segments[segments.length - 1];
    if (prev) prev.to = sw.at;
    segments.push({
      account: sw.to,
      from: sw.at,
      to: null,
      tokens: 0,
      cost: 0,
      switch: { mode: sw.mode, forced: sw.forced },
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
    if (!cur || cur.account !== r.account) {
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
  const store = new LedgerStore({ path: opts.path, now });

  const resolveAccountName = (backend: LedgerBackend, account: string): string | null => {
    try {
      return opts.accountInfo(backend, account)?.name ?? null;
    } catch {
      return null;
    }
  };

  return {
    sink: store,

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

      // 按 (backend, account) 汇总最小/最大时间范围，利用 (backend, account, at) 索引分账号查询
      const ranges = new Map<string, { backend: LedgerBackend; account: string; minAt: number; maxAt: number }>();
      for (const sh of shells) {
        const lo = sh.start - EXTERNAL_TOLERANCE_MS;
        const hi = Math.min(sh.end, currentNow) + EXTERNAL_TOLERANCE_MS;
        // Kiro 月窗口同时统计 Kiro CLI 委派（同一个 Kiro 账号）
        for (const backend of windowRequestBackends(sh)) {
          const key = `${backend}\0${sh.account}`;
          const existing = ranges.get(key);
          if (!existing) {
            ranges.set(key, { backend, account: sh.account, minAt: lo, maxAt: hi });
          } else {
            if (lo < existing.minAt) existing.minAt = lo;
            if (hi > existing.maxAt) existing.maxAt = hi;
          }
        }
      }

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

      const prices = opts.prices();
      const nameCache = new Map<string, string | null>();
      const getName = (backend: LedgerBackend, account: string): string | null => {
        const k = `${backend}\0${account}`;
        if (!nameCache.has(k)) nameCache.set(k, resolveAccountName(backend, account));
        return nameCache.get(k) ?? null;
      };

      const windows = shells.map((sh) => {
        const reqs = windowRequestBackends(sh).flatMap((b) => requestsByAccount.get(`${b}\0${sh.account}`) ?? []);
        return toWindowSummary(
          buildWindowDetail(sh, reqs, {
            prices,
            now: currentNow,
            accountName: getName(sh.backend, sh.account),
          }),
        );
      });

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
        )
        .sort((a, b) => a.at - b.at);

      return buildWindowDetail(shell, requests, {
        prices: opts.prices(),
        now: currentNow,
        accountName: resolveAccountName(shell.backend, shell.account),
      });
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
