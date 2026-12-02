// 豆包语音用量计数与免费额度/月度上限策略：
// - 每次成功的云端调用记录 tts3（汉字/全角计 2、其余计 1）、tts2（每字计 1）、asr（送出音频秒数）。
// - 按天汇总原子落盘到 ~/.cosyee/speech/usage.json，支持按控制台剩余量校准偏移。
// - free-only 模式下单项累计 >= 98% 免费额度（或免费期过期）即停用；allow-paid 下按单价估算本月费用达到月度上限即停用。
import fs from 'node:fs';
import path from 'node:path';
import type {
  SpeechBillingPolicy,
  SpeechSettings,
  SpeechUsageDay,
  SpeechUsageItem,
  SpeechUsageKind,
  SpeechUsageView,
} from '@cosyee/shared';
import { speechRoot } from './assets.js';

export const USAGE_FILE = 'usage.json';

/** 免费额度起算日与到期日（起算 2026-12-02，有效期半年） */
export const QUOTA_START_DATE = '2026-12-02';
export const QUOTA_EXPIRE_DATE = '2027-06-02';

/** free-only 停用阈值：达到免费额度 98% 即视为用完 */
export const FREE_STOP_THRESHOLD = 0.98;

/** 免费额度（tts3 字符、tts2 字、asr 秒 = 20 小时） */
export const FREE_QUOTA: Readonly<Record<SpeechUsageKind, number>> = {
  tts3: 20_000,
  tts2: 20_000,
  asr: 20 * 3600,
};

/** 展示单价：tts3 1.5 元/万字符、tts2 3 元/万字、asr 1 元/小时 */
export const UNIT_PRICE_YUAN: Readonly<Record<SpeechUsageKind, number>> = {
  tts3: 1.5,
  tts2: 3.0,
  asr: 1.0,
};

/** 每计费单位单价（元/字符 或 元/秒） */
export const PRICE_PER_UNIT: Readonly<Record<SpeechUsageKind, number>> = {
  tts3: 1.5 / 10_000,
  tts2: 3.0 / 10_000,
  asr: 1.0 / 3600,
};

/** 初始校准值：tts2 已用 1506 字（控制台剩 18494）、tts3 已用 0、asr 已用 0.03 小时（108 秒） */
export const INITIAL_USAGE_OFFSETS: Readonly<Record<SpeechUsageKind, number>> = {
  tts3: 0,
  tts2: 1506,
  asr: 0.03 * 3600,
};

const USAGE_KINDS: readonly SpeechUsageKind[] = ['tts3', 'tts2', 'asr'];
const CJK_OR_FULLWIDTH_RE = /[\p{Script=Han}\u2E80-\u303F\u3040-\u30FF\uFE30-\uFE4F\uFF01-\uFF60\uFFE0-\uFFE6]/u;

/** 计算 3.0 计费字符数：汉字与全角字符计 2，其余计 1 */
export function countTts3Chars(text: string): number {
  let total = 0;
  for (const ch of text) {
    total += CJK_OR_FULLWIDTH_RE.test(ch) ? 2 : 1;
  }
  return total;
}

/** 计算 2.0 计费字数：每字计 1 */
export function countTts2Chars(text: string): number {
  let total = 0;
  for (const _ch of text) total += 1;
  return total;
}

export function usageFilePath(): string {
  return path.join(speechRoot(), USAGE_FILE);
}

interface DailyBucket {
  tts3: number;
  tts2: number;
  asr: number;
}

interface UsageFileData {
  version: 1;
  offsets: Record<SpeechUsageKind, number>;
  days: Record<string, DailyBucket>;
}

function emptyBucket(): DailyBucket {
  return { tts3: 0, tts2: 0, asr: 0 };
}

function defaultData(): UsageFileData {
  return {
    version: 1,
    offsets: { ...INITIAL_USAGE_OFFSETS },
    days: {},
  };
}

function formatLocalDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function addDays(d: Date, delta: number): Date {
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  next.setDate(next.getDate() + delta);
  return next;
}

function roundQty(kind: SpeechUsageKind, val: number): number {
  if (kind === 'asr') return Math.round(val * 100) / 100;
  return Math.round(val);
}

function roundYuan(val: number): number {
  return Math.round(val * 10_000) / 10_000;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function sanitizeUsageData(raw: unknown): UsageFileData {
  const out = defaultData();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const obj = raw as Record<string, unknown>;
  if (obj.offsets && typeof obj.offsets === 'object' && !Array.isArray(obj.offsets)) {
    const off = obj.offsets as Record<string, unknown>;
    for (const k of USAGE_KINDS) {
      if (typeof off[k] === 'number' && Number.isFinite(off[k])) {
        out.offsets[k] = off[k];
      }
    }
  }
  if (obj.days && typeof obj.days === 'object' && !Array.isArray(obj.days)) {
    for (const [date, val] of Object.entries(obj.days as Record<string, unknown>)) {
      if (!DATE_RE.test(date) || !val || typeof val !== 'object' || Array.isArray(val)) continue;
      const b = val as Record<string, unknown>;
      out.days[date] = {
        tts3: typeof b.tts3 === 'number' && Number.isFinite(b.tts3) && b.tts3 >= 0 ? b.tts3 : 0,
        tts2: typeof b.tts2 === 'number' && Number.isFinite(b.tts2) && b.tts2 >= 0 ? b.tts2 : 0,
        asr: typeof b.asr === 'number' && Number.isFinite(b.asr) && b.asr >= 0 ? b.asr : 0,
      };
    }
  }
  return out;
}

export interface SpeechUsageStoreOptions {
  /** 落盘文件路径（默认 ~/.cosyee/speech/usage.json，测试可覆盖） */
  file?: string;
  /** 当前时间提供函数（测试可覆盖） */
  now?: () => Date;
}

export type UsagePolicyInput = Pick<SpeechSettings, 'billing' | 'monthlyCapYuan'>;

export class SpeechUsageStore {
  private readonly file: string;
  private readonly nowFn: () => Date;
  private data: UsageFileData;

  constructor(opts: SpeechUsageStoreOptions = {}) {
    this.file = opts.file ?? usageFilePath();
    this.nowFn = opts.now ?? (() => new Date());
    this.data = this.load();
  }

  private load(): UsageFileData {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as unknown;
      return sanitizeUsageData(raw);
    } catch {
      return defaultData();
    }
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, this.file);
  }

  private sumRecorded(kind: SpeechUsageKind): number {
    let sum = 0;
    for (const b of Object.values(this.data.days)) {
      sum += b[kind];
    }
    return sum;
  }

  /** 记录一次成功的云端调用用量（按本机日期汇总并原子落盘） */
  record(kind: SpeechUsageKind, amount: number): void {
    if (!Number.isFinite(amount) || amount <= 0) return;
    const today = formatLocalDate(this.nowFn());
    const bucket = (this.data.days[today] ??= emptyBucket());
    bucket[kind] = roundQty(kind, bucket[kind] + amount);
    this.save();
  }

  /** 按控制台剩余免费额度校准偏移量（remaining 单位与对应项一致：tts3/tts2 为字符，asr 为秒） */
  calibrate(kind: SpeechUsageKind, remaining: number): void {
    if (!Number.isFinite(remaining) || remaining < 0) {
      throw new Error('remaining 必须是非负数字');
    }
    const targetUsed = Math.max(0, FREE_QUOTA[kind] - remaining);
    const recorded = this.sumRecorded(kind);
    this.data.offsets[kind] = roundQty(kind, targetUsed - recorded);
    this.save();
  }

  /** 生成完整的用量与额度状态视图 */
  view(policy: UsagePolicyInput): SpeechUsageView {
    const now = this.nowFn();
    const todayStr = formatLocalDate(now);
    const monthPrefix = todayStr.slice(0, 7); // YYYY-MM
    const quotaExpired = todayStr >= QUOTA_EXPIRE_DATE;
    const billing: SpeechBillingPolicy = policy.billing === 'allow-paid' ? 'allow-paid' : 'free-only';
    const monthlyCapYuan =
      typeof policy.monthlyCapYuan === 'number' && Number.isFinite(policy.monthlyCapYuan) && policy.monthlyCapYuan >= 0
        ? policy.monthlyCapYuan
        : 30;

    // 按日期升序累计，准确拆分免费额度内与超出免费额度的付费量
    const allDates = Object.keys(this.data.days).sort();
    const cum: Record<SpeechUsageKind, number> = {
      tts3: this.data.offsets.tts3,
      tts2: this.data.offsets.tts2,
      asr: this.data.offsets.asr,
    };
    const monthUsed: Record<SpeechUsageKind, number> = { tts3: 0, tts2: 0, asr: 0 };
    const monthPaid: Record<SpeechUsageKind, number> = { tts3: 0, tts2: 0, asr: 0 };
    const dayCostMap = new Map<string, number>();

    for (const date of allDates) {
      const bucket = this.data.days[date]!;
      const isExpiredDay = date >= QUOTA_EXPIRE_DATE;
      const isThisMonth = date.startsWith(monthPrefix);
      let dayCost = 0;

      for (const k of USAGE_KINDS) {
        const amt = bucket[k];
        const prev = cum[k];
        const next = prev + amt;
        cum[k] = next;

        const paidAmt = isExpiredDay
          ? amt
          : Math.max(0, next - FREE_QUOTA[k]) - Math.max(0, prev - FREE_QUOTA[k]);

        dayCost += paidAmt * PRICE_PER_UNIT[k];
        if (isThisMonth) {
          monthUsed[k] += amt;
          monthPaid[k] += paidAmt;
        }
      }

      dayCostMap.set(date, roundYuan(dayCost));
    }

    const monthEstimatedByKind: Record<SpeechUsageKind, number> = {
      tts3: roundYuan(monthPaid.tts3 * PRICE_PER_UNIT.tts3),
      tts2: roundYuan(monthPaid.tts2 * PRICE_PER_UNIT.tts2),
      asr: roundYuan(monthPaid.asr * PRICE_PER_UNIT.asr),
    };
    const totalMonthEstimatedYuan = roundYuan(
      monthEstimatedByKind.tts3 + monthEstimatedByKind.tts2 + monthEstimatedByKind.asr,
    );

    const todayBucket = this.data.days[todayStr] ?? emptyBucket();
    const items = {} as Record<SpeechUsageKind, SpeechUsageItem>;

    for (const k of USAGE_KINDS) {
      const used = roundQty(k, Math.max(0, cum[k]));
      const freeQuota = FREE_QUOTA[k];
      const remaining = roundQty(k, Math.max(0, freeQuota - used));

      let stopped = false;
      let stopReason: SpeechUsageItem['stopReason'];
      if (billing === 'free-only') {
        if (quotaExpired) {
          stopped = true;
          stopReason = 'expired';
        } else if (used >= freeQuota * FREE_STOP_THRESHOLD) {
          stopped = true;
          stopReason = 'free-quota';
        }
      } else {
        // allow-paid：超过免费额度（或免费期过期）后按月度上限停用
        const exceedsFree = quotaExpired || used >= freeQuota;
        if (monthlyCapYuan > 0 && totalMonthEstimatedYuan >= monthlyCapYuan) {
          stopped = true;
          stopReason = 'monthly-cap';
        } else if (monthlyCapYuan === 0 && exceedsFree) {
          stopped = true;
          stopReason = 'monthly-cap';
        }
      }

      items[k] = {
        kind: k,
        unit: k === 'asr' ? 'seconds' : 'chars',
        freeQuota,
        used,
        remaining,
        today: roundQty(k, todayBucket[k]),
        month: roundQty(k, monthUsed[k]),
        monthEstimatedYuan: monthEstimatedByKind[k],
        unitPriceYuan: UNIT_PRICE_YUAN[k],
        stopped,
        ...(stopReason ? { stopReason } : {}),
      };
    }

    // 近 30 天按天数组（从 29 天前到今天）
    const days: SpeechUsageDay[] = [];
    for (let i = 29; i >= 0; i--) {
      const date = formatLocalDate(addDays(now, -i));
      const b = this.data.days[date];
      days.push({
        date,
        tts3: b ? roundQty('tts3', b.tts3) : 0,
        tts2: b ? roundQty('tts2', b.tts2) : 0,
        asr: b ? roundQty('asr', b.asr) : 0,
        estimatedYuan: dayCostMap.get(date) ?? 0,
      });
    }

    const ttsStopped = items.tts3.stopped && items.tts2.stopped;
    const asrStopped = items.asr.stopped;

    return {
      quotaStartDate: QUOTA_START_DATE,
      quotaExpireDate: QUOTA_EXPIRE_DATE,
      quotaExpired,
      stopThreshold: FREE_STOP_THRESHOLD,
      billing,
      monthlyCapYuan,
      items,
      days,
      monthEstimatedYuan: totalMonthEstimatedYuan,
      ttsStopped,
      asrStopped,
      anyStopped: items.tts3.stopped || items.tts2.stopped || items.asr.stopped,
    };
  }

  /** 判断某项云端能力当前是否已停用 */
  isStopped(kind: SpeechUsageKind, policy: UsagePolicyInput): boolean {
    return this.view(policy).items[kind].stopped;
  }
}
