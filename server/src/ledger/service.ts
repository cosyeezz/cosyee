// 订阅用量账本：对外服务入口（串联 SQLite 存储 + 窗口计算）。
import { missingPrice } from '../observability/host.js';
import {
  costTotal,
  requestCost,
  type LedgerBackend,
  type LedgerSummary,
  type LedgerSummaryAccount,
  type LedgerSummaryBackend,
  type LedgerSummaryDay,
  type LedgerSummaryModel,
  type LedgerSummaryRange,
  type LedgerUsageTotals,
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
  addTokens,
  buildWindowDetail,
  calcRequestCost,
  emptyTokens,
  isUnfinalizedEstimate,
  parseWindowId,
  roundCredits,
  sliceWindowShells,
  toWindowSummary,
  windowRequestBackends,
} from './windows.js';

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

function emptyUsageTotals(): LedgerUsageTotals {
  return {
    requests: 0,
    tokens: emptyTokens(),
    costUsd: 0,
    unpricedRequests: 0,
  };
}

function addUsageTotals(
  dst: LedgerUsageTotals,
  r: LedgerRequest,
  cost: number | null,
  reqCredits: number,
): void {
  dst.requests++;
  addTokens(dst.tokens, r);
  if (cost === null) {
    dst.unpricedRequests++;
  } else {
    dst.costUsd += cost;
  }
  if (reqCredits > 0) {
    dst.credits = roundCredits((dst.credits ?? 0) + reqCredits);
  }
}

function formatLocalDay(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function createLedger(opts: LedgerServiceOptions): LedgerService {
  const now = opts.now ?? Date.now;
  const store = new LedgerStore({ path: opts.path, now, onCommitted: opts.onCommitted });

  const resolveAccountName = (backend: LedgerBackend, account: string): string | null => {
    try {
      return opts.accountInfo(backend, account)?.name ?? null;
    } catch {
      return null;
    }
  };

  const summaryCache = new Map<
    LedgerSummaryRange,
    { at: number; writeSeq: number; dayKey: string; result: LedgerSummary }
  >();
  const SUMMARY_CACHE_TTL_MS = 5_000;

  return {
    sink: store,
    ...(opts.onCommitted ? { flush: () => store.flush(), requestsAfter: (after, limit) => store.requestsAfter(after, limit) } : {}),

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
      const days = range === '1d' ? 1 : range === '7d' ? 7 : 30;
      const endDate = new Date(untilAt);
      const y = endDate.getFullYear();
      const m = endDate.getMonth();
      const d = endDate.getDate();
      const todayKey = formatLocalDay(endDate);
      const seq = store.writeSeq();
      const hit = summaryCache.get(range);
      if (hit && hit.writeSeq === seq && hit.dayKey === todayKey && untilAt >= hit.at && untilAt - hit.at < SUMMARY_CACHE_TTL_MS) {
        return hit.result;
      }

      const daily: LedgerSummaryDay[] = [];
      const dayMap = new Map<string, LedgerSummaryDay>();
      for (let i = 0; i < days; i++) {
        const dt = new Date(y, m, d - (days - 1) + i);
        const dayKey = formatLocalDay(dt);
        const bucket: LedgerSummaryDay = {
          day: dayKey,
          start: dt.getTime(),
          byBackend: {},
          byNode: {},
        };
        daily.push(bucket);
        dayMap.set(dayKey, bucket);
      }
      const sinceAt = daily[0]!.start;

      const requests = store.queryRequests({ sinceAt, untilAt });
      if (!store.enabled()) return emptyDisabled();

      const prices = opts.prices();
      const totals = emptyUsageTotals();

      const nameCache = new Map<string, string | null>();
      const getName = (backend: LedgerBackend, account: string): string | null => {
        const k = `${backend}\0${account}`;
        if (!nameCache.has(k)) nameCache.set(k, resolveAccountName(backend, account));
        return nameCache.get(k) ?? null;
      };

      type AccountBuild = {
        node: LedgerSummaryAccount;
        models: Map<string | null, LedgerSummaryModel>;
      };
      type BackendBuild = {
        node: LedgerSummaryBackend;
        accounts: Map<string, AccountBuild>;
      };
      const backendMap = new Map<LedgerBackend, BackendBuild>();
      let reportedMissingPrice = false;

      for (const r of requests) {
        if (r.at < sinceAt || r.at >= untilAt) continue;

        const reqCredits = typeof r.credits === 'number' && r.credits > 0 ? r.credits : 0;
        const unfinalized = reqCredits === 0 && isUnfinalizedEstimate(r);
        // 总用量的花费是「按价格表折算的等效花费」：按积分 / credits 计费的请求只要模型有定价也照价折算，
        // 否则同一模型在开始记积分前后口径不一（前几天有花费、之后突然为 0）；模型无定价时记 0 且不算未计价，
        // 积分另在 credits 里累计。额度窗口（windows.ts）仍按实际计费口径，积分请求不折美元。
        const cost = unfinalized ? null : calcRequestCost(prices, r) ?? (reqCredits > 0 ? 0 : null);

        // 一次汇总只报一次，未定稿估算不是缺价。
        if (!reportedMissingPrice && cost === null && !unfinalized) {
          missingPrice();
          reportedMissingPrice = true;
        }
        addUsageTotals(totals, r, cost, reqCredits);

        // 按天分桶
        const dayBucket = dayMap.get(formatLocalDay(new Date(r.at)));
        if (dayBucket) {
          let bTotals = dayBucket.byBackend[r.backend];
          if (!bTotals) {
            bTotals = emptyUsageTotals();
            dayBucket.byBackend[r.backend] = bTotals;
          }
          addUsageTotals(bTotals, r, cost, reqCredits);

          const accNodeKey = `${r.backend}|${r.account}`;
          let accDayTotals = dayBucket.byNode[accNodeKey];
          if (!accDayTotals) {
            accDayTotals = emptyUsageTotals();
            dayBucket.byNode[accNodeKey] = accDayTotals;
          }
          addUsageTotals(accDayTotals, r, cost, reqCredits);

          const modelNodeKey = `${r.backend}|${r.account}|${r.model ?? ''}`;
          let modelDayTotals = dayBucket.byNode[modelNodeKey];
          if (!modelDayTotals) {
            modelDayTotals = emptyUsageTotals();
            dayBucket.byNode[modelNodeKey] = modelDayTotals;
          }
          addUsageTotals(modelDayTotals, r, cost, reqCredits);
        }

        // 树聚合：后端 → 账号 → 模型
        let bBuild = backendMap.get(r.backend);
        if (!bBuild) {
          bBuild = {
            node: { ...emptyUsageTotals(), backend: r.backend, accounts: [] },
            accounts: new Map(),
          };
          backendMap.set(r.backend, bBuild);
        }
        addUsageTotals(bBuild.node, r, cost, reqCredits);

        let aBuild = bBuild.accounts.get(r.account);
        if (!aBuild) {
          aBuild = {
            node: {
              ...emptyUsageTotals(),
              account: r.account,
              accountName: getName(r.backend, r.account),
              accountKind: r.accountKind,
              models: [],
            },
            models: new Map(),
          };
          bBuild.accounts.set(r.account, aBuild);
        } else {
          aBuild.node.accountKind = r.accountKind;
        }
        addUsageTotals(aBuild.node, r, cost, reqCredits);

        let mNode = aBuild.models.get(r.model);
        if (!mNode) {
          mNode = { ...emptyUsageTotals(), model: r.model };
          aBuild.models.set(r.model, mNode);
        }
        addUsageTotals(mNode, r, cost, reqCredits);
      }

      const tree: LedgerSummaryBackend[] = [];
      for (const bBuild of backendMap.values()) {
        const accounts: LedgerSummaryAccount[] = [];
        for (const aBuild of bBuild.accounts.values()) {
          aBuild.node.models = [...aBuild.models.values()].sort(
            (a, b) => b.requests - a.requests || b.costUsd - a.costUsd || (a.model ?? '').localeCompare(b.model ?? ''),
          );
          accounts.push(aBuild.node);
        }
        bBuild.node.accounts = accounts.sort(
          (a, b) => b.requests - a.requests || b.costUsd - a.costUsd || a.account.localeCompare(b.account),
        );
        tree.push(bBuild.node);
      }
      tree.sort(
        (a, b) => b.requests - a.requests || b.costUsd - a.costUsd || a.backend.localeCompare(b.backend),
      );

      const result: LedgerSummary = {
        enabled: store.enabled(),
        range,
        sinceAt,
        untilAt,
        totals,
        daily,
        tree,
      };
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
