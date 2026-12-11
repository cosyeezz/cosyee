// 发送前压缩卡费用估算（纯逻辑，不做 IO）：
// 按当前模型、上下文 token 数、缓存 TTL 与账号计费方式，估算「先整理再压缩」「直接压缩」「新会话执行」三个选项的花费。
import {
  effectivePrices,
  findPrice,
  recacheCost,
  type CompactOptionCost,
  type LedgerAccountKind,
  type LedgerWindowList,
  type PriceTable,
} from '@cosyee/shared';

const M = 1_000_000;
const DIRECT_OUTPUT_TOKENS = 4_000;
const CHECK_OUTPUT_TOKENS = 2_000;
const HANDOFF_OUTPUT_TOKENS = 3_000;
const TTL_1H_MS = 60 * 60 * 1000;

export interface CompactCostEstimate {
  billing: 'api' | 'subscription' | 'other';
  options: {
    check: CompactOptionCost;
    direct: CompactOptionCost;
    handoff?: CompactOptionCost;
  };
}

export interface EstimateCompactCostsInput {
  table: PriceTable;
  model: string | null | undefined;
  usedTokens: number;
  ttlMs: number;
  accountKind: LedgerAccountKind;
  /** 订阅账号用于换算百分比的账本窗口（session 优先，其次 weekly） */
  usdPer100?: { value: number; window: 'session' | 'weekly' } | null;
  /** 是否有多账号能力（没有时不返回 handoff 选项） */
  allowHandoff: boolean;
}

const UNKNOWN_COST: CompactOptionCost = { usd: null, percent: null };

/** 从账本窗口列表里挑出用于折算订阅百分比的 usdPer100（session 优先，其次 weekly；优先当前窗口） */
export function pickSubscriptionUsdPer100(
  sessionList?: LedgerWindowList | null,
  weeklyList?: LedgerWindowList | null,
): { value: number; window: 'session' | 'weekly' } | null {
  const fromList = (list: LedgerWindowList | null | undefined, window: 'session' | 'weekly') => {
    const rows = list?.windows ?? [];
    const cur = rows.find((w) => w.current && typeof w.estimate.usdPer100 === 'number' && w.estimate.usdPer100 > 0);
    if (cur) return { value: cur.estimate.usdPer100!, window };
    const latest = rows.find((w) => typeof w.estimate.usdPer100 === 'number' && w.estimate.usdPer100 > 0);
    if (latest) return { value: latest.estimate.usdPer100!, window };
    return null;
  };
  return fromList(sessionList, 'session') ?? fromList(weeklyList, 'weekly');
}

export function estimateCompactCosts(input: EstimateCompactCostsInput): CompactCostEstimate {
  const { table, model, usedTokens, ttlMs, accountKind, usdPer100, allowHandoff } = input;
  const used = Number.isFinite(usedTokens) && usedTokens > 0 ? usedTokens : 0;

  if (accountKind === 'kiro') {
    return {
      billing: 'other',
      options: {
        check: { ...UNKNOWN_COST },
        direct: { ...UNKNOWN_COST },
        ...(allowHandoff ? { handoff: { ...UNKNOWN_COST } } : {}),
      },
    };
  }

  const mp = findPrice(table, model);
  if (!mp) {
    return {
      billing: 'other',
      options: {
        check: { ...UNKNOWN_COST },
        direct: { ...UNKNOWN_COST },
        ...(allowHandoff ? { handoff: { ...UNKNOWN_COST } } : {}),
      },
    };
  }

  const ttl: '5m' | '1h' = ttlMs >= TTL_1H_MS ? '1h' : '5m';
  const recache = recacheCost(table, model, used, ttl) ?? 0;
  const prices = effectivePrices(mp, { input: 0, create: used, read: 0 });

  const directUsd = recache + (DIRECT_OUTPUT_TOKENS * prices.output) / M;
  const checkUsd = directUsd + (used * prices.read + CHECK_OUTPUT_TOKENS * prices.output) / M;
  const handoffUsd = recache + (HANDOFF_OUTPUT_TOKENS * prices.output) / M;

  const billing: 'api' | 'subscription' = accountKind === 'subscription' ? 'subscription' : 'api';
  const sub = billing === 'subscription' && usdPer100 && usdPer100.value > 0 ? usdPer100 : null;

  const toCost = (usd: number): CompactOptionCost => ({
    usd,
    percent: sub ? (usd / sub.value) * 100 : null,
    ...(sub ? { window: sub.window } : {}),
  });

  return {
    billing,
    options: {
      check: toCost(checkUsd),
      direct: toCost(directUsd),
      ...(allowHandoff ? { handoff: toCost(handoffUsd) } : {}),
    },
  };
}
