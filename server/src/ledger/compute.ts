// 用量账本的计算部分。旧账本与新账本读取端共用，数据来源不同，公式只有一份。
import { missingPrice } from '../observability/host.js';
import type {
  LedgerBackend, LedgerSummary, LedgerSummaryAccount, LedgerSummaryBackend, LedgerSummaryDay, LedgerSummaryModel,
  LedgerSummaryRange, LedgerUsageTotals, LedgerWindowDetail, LedgerWindowSummary, PriceTable,
} from '@cosyee/shared';
import type { LedgerRequest } from './sink.js';
import {
  EXTERNAL_TOLERANCE_MS, addTokens, buildWindowDetail, calcRequestCost, emptyTokens, isUnfinalizedEstimate, roundCredits,
  toWindowSummary, windowRequestBackends, type WindowShell,
} from './windows.js';

export type AccountName = (backend: LedgerBackend, account: string) => string | null;
export interface AccountRange { backend: LedgerBackend; account: string; minAt: number; maxAt: number }

/** 每个账号只问一次显示名，查询出错按没有处理。 */
export function accountNames(info: (backend: LedgerBackend, account: string) => { name: string | null } | null): AccountName {
  const cache = new Map<string, string | null>();
  return (backend, account) => {
    const key = `${backend}\0${account}`;
    if (!cache.has(key)) {
      let name: string | null = null;
      try { name = info(backend, account)?.name ?? null; } catch { /* 显示名缺失不影响账目 */ }
      cache.set(key, name);
    }
    return cache.get(key) ?? null;
  };
}

/** 各窗口需要哪些账号、哪段时间的请求 */
export function windowRanges(shells: readonly WindowShell[], currentNow: number): Map<string, AccountRange> {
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
  return ranges;
}

export function windowSummaries(shells: readonly WindowShell[], requestsByAccount: ReadonlyMap<string, LedgerRequest[]>,
    prices: PriceTable, now: number, nameOf: AccountName): LedgerWindowSummary[] {
  return shells.map((sh) => {
    const reqs = windowRequestBackends(sh).flatMap((b) => requestsByAccount.get(`${b}\0${sh.account}`) ?? []);
    return toWindowSummary(buildWindowDetail(sh, reqs, { prices, now, accountName: nameOf(sh.backend, sh.account) }));
  });
}

export function windowDetail(shell: WindowShell, requests: LedgerRequest[], prices: PriceTable, now: number,
    nameOf: AccountName): LedgerWindowDetail {
  return buildWindowDetail(shell, requests.sort((a, b) => a.at - b.at), {
    prices, now, accountName: nameOf(shell.backend, shell.account),
  });
}

export function emptyUsageTotals(): LedgerUsageTotals {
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

export function formatLocalDay(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 总用量按本地自然日统计 */
export function summaryDays(range: LedgerSummaryRange, untilAt: number) {
  const days = range === '1d' ? 1 : range === '7d' ? 7 : 30;
  const endDate = new Date(untilAt);
  const y = endDate.getFullYear();
  const m = endDate.getMonth();
  const d = endDate.getDate();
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
  return { daily, dayMap, sinceAt };
}

export function createSummary(range: LedgerSummaryRange, untilAt: number, prices: PriceTable, getName: AccountName) {
  const { daily, dayMap, sinceAt } = summaryDays(range, untilAt);
  const totals = emptyUsageTotals();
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

  function add(r: LedgerRequest): void {
    if (r.at < sinceAt || r.at >= untilAt) return;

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

  function finish(enabled: boolean): LedgerSummary {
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
    return { enabled, range, sinceAt, untilAt, totals, daily, tree };
  }

  return { sinceAt, add, finish };
}
