// 积分类别 + 积分包 → 带重置 / 过期时间的展示分组（纯函数，按读取时刻推算，不落盘）。
import type { WorkbuddyCreditGroup, WorkbuddyPackage } from './client.js';
import { DAY_MS, beijingDateKey, beijingDayStartMs } from './time.js';

export interface EnrichedCreditGroup extends WorkbuddyCreditGroup {
  /** 下次重置时间（订阅周期 / 月度包的最早 CycleEndTime + 1s） */
  resetsAt?: number;
  /** 最早过期时间（一次性奖励 / 购买包） */
  expiresAt?: number;
  /** 最早过期的那个包里剩余的积分 */
  expiringCredits?: number;
}

/** 赠送类周期包（套餐赠送积分） */
const PLAN_BONUS_CODES: ReadonlySet<string> = new Set([
  'TCACA_code_028_NtpWi0jzXs',
  'TCACA_code_029_6wCGEWquYy',
  'TCACA_code_030_BjSt89qTvr',
]);
/** 购买类一次性包（购买积分） */
const ADDON_CODES: ReadonlySet<string> = new Set(['TCACA_code_009_0XmEQc2xOf', 'TCACA_code_038_OhvqZtiPKr']);

const cyclic = (p: WorkbuddyPackage) => p.capacityType === 2 || p.capacityType === 4;

function packagesOf(kind: string, pkgs: readonly WorkbuddyPackage[]): WorkbuddyPackage[] {
  switch (kind) {
    case 'plan_base':
      return pkgs.filter((p) => cyclic(p) && !PLAN_BONUS_CODES.has(p.code));
    case 'plan_bonus':
      return pkgs.filter((p) => cyclic(p) && PLAN_BONUS_CODES.has(p.code));
    case 'addon':
      return pkgs.filter((p) => p.capacityType === 1 && ADDON_CODES.has(p.code));
    case 'benefit':
      return pkgs.filter((p) => p.capacityType === 1 && !ADDON_CODES.has(p.code));
    default:
      return [];
  }
}

export function enrichCreditGroups(
  groups: readonly WorkbuddyCreditGroup[],
  pkgs: readonly WorkbuddyPackage[] | undefined,
  now: number,
): EnrichedCreditGroup[] {
  const valid = (pkgs ?? []).filter((p) => p.status === 0);
  const today = beijingDateKey(now);
  const out: EnrichedCreditGroup[] = [];
  for (const g of groups) {
    const mine = packagesOf(g.kind, valid);
    const e: EnrichedCreditGroup = { ...g };
    if (g.kind === 'plan_base' || g.kind === 'plan_bonus') {
      const ends = mine.map((p) => (p.cycleEnd === null ? null : p.cycleEnd + 1000)).filter((t): t is number => t !== null && t > now);
      if (ends.length > 0) e.resetsAt = Math.min(...ends);
    } else if (g.kind === 'benefit' || g.kind === 'addon') {
      let best: WorkbuddyPackage | null = null;
      for (const p of mine) {
        if (p.remain <= 0 || p.deductionEnd === null || p.deductionEnd <= now) continue;
        if (!best || p.deductionEnd < best.deductionEnd!) best = p;
      }
      if (best) {
        e.expiresAt = best.deductionEnd!;
        e.expiringCredits = best.remain;
      }
    }
    out.push(e);
  }
  // 切片周期包当天的切片额度：额外一个「今日」组（不计入合计，它是套餐基础的一部分）
  const nextMidnight = beijingDayStartMs(now) + DAY_MS;
  for (const p of valid) {
    if (!p.slice || p.slice.day !== today) continue;
    out.push({
      kind: `slice:${p.code}`,
      name: '今日切片额度',
      total: p.slice.total,
      remain: p.slice.remain,
      used: Math.max(0, Math.round((p.slice.total - p.slice.remain) * 100) / 100),
      resetsAt: nextMidnight,
    });
  }
  return out;
}
