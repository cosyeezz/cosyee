// 统一额度窗口类型、唯一严重度阈值与窗口分类/筛选纯函数（前后端共用）。
import type { AccountFamily, CodeBuddyCredits, DshQuota, KiroBalance, UsageSeverity } from './protocol.ts';

/** 唯一额度严重度阈值：已用达到 75% 黄（warning），达到 90% 红（critical） */
export const QUOTA_WARNING_PERCENT = 75;
export const QUOTA_CRITICAL_PERCENT = 90;

const RESET_DRIFT_MS = 30_000;
export function sameQuotaCycle(a: number, b: number): boolean {
  return Math.abs(a - b) <= RESET_DRIFT_MS;
}

export function quotaAllowed(window: Parameters<typeof quotaRejected>[0]): boolean {
  return !quotaRejected(window) && (window?.status === 'allowed' || window?.status === 'allowed_warning');
}

/** 只承认上游的明确拒绝，不从颜色或百分比反推。 */
export function quotaRejected(window: { status?: unknown; severity?: unknown; rejected?: unknown } | null | undefined): boolean {
  return window?.rejected === true || window?.status === 'rejected' || window?.severity === 'rejected';
}

/**
 * 唯一额度严重度计算函数（按已用百分比 0–100）。
 * reported 是上游明确给出的状态（如已拒绝请求），只会让颜色更重，不会减轻。
 */
export function quotaSeverity(usedPercent: number | null | undefined, reported?: unknown): UsageSeverity {
  const used = typeof usedPercent === 'number' && Number.isFinite(usedPercent) ? usedPercent : 0;
  if (reported === 'critical' || reported === 'rejected' || used >= QUOTA_CRITICAL_PERCENT) return 'critical';
  if (reported === 'warning' || reported === 'allowed_warning' || used >= QUOTA_WARNING_PERCENT) return 'warning';
  return 'normal';
}

/** 剩余口径的颜色档（由 quotaSeverity 换算，避免维护第二套阈值） */
export type QuotaRemainTone = 'ok' | 'warn' | 'danger';

export function quotaRemainTone(remainPercent: number | null | undefined): QuotaRemainTone {
  if (typeof remainPercent !== 'number' || !Number.isFinite(remainPercent)) return 'ok';
  const sev = quotaSeverity(100 - remainPercent);
  return sev === 'critical' ? 'danger' : sev === 'warning' ? 'warn' : 'ok';
}

export function worstQuotaSeverity(windows: readonly { severity?: UsageSeverity }[]): UsageSeverity {
  let worst: UsageSeverity = 'normal';
  for (const w of windows) {
    if (w.severity === 'critical') return 'critical';
    if (w.severity === 'warning') worst = 'warning';
  }
  return worst;
}

export function clampQuotaPercent(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n)));
}

type AdviceWindow = {
  key: string; resetsAt: number | null; rejected?: boolean; unavailableReason?: QuotaUnavailableReason | null;
  adviceUntil?: number;
} & ({ usedPercent: number | null } | { percent: number | null });

function used(w: AdviceWindow) {
  const n = 'percent' in w ? w.percent : w.usedPercent;
  return n !== null && Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

export function quotaBlock(w: AdviceWindow) {
  if (quotaRejected(w)) return '上游拒绝';
  const n = used(w);
  return n !== null && clampQuotaPercent(100 - n) === 0 ? '已用尽' : null;
}

export function liveQuotaWindows<T extends AdviceWindow>(ws: readonly T[], now: number) {
  return ws.filter(w => (w.adviceUntil === undefined || now < w.adviceUntil)
    && !w.unavailableReason && !isQuotaWindowExpired(w.resetsAt, now));
}

function tighter(w: AdviceWindow, other: AdviceWindow) {
  return (used(w) ?? -1) > (used(other) ?? -1) ||
    (used(w) === used(other) && (w.resetsAt ?? Infinity) < (other.resetsAt ?? Infinity));
}

/** 拒绝优先于缺值。看板按选中窗口原值排序，推荐按显示余量取首个瓶颈。 */
export function decideLiveWindows<T extends AdviceWindow>(live: T[], selected?: readonly T[]) {
  let lowest: T | null = null;
  let tightest: T | null = null;
  let blocked: T | null = null;
  let incomplete = false;
  let until = 0;
  let remain: number | null = null;
  for (const w of live) {
    if (quotaBlock(w)) {
      until = Math.max(until, w.resetsAt ?? Infinity);
      if (!blocked || (w.rejected && !blocked.rejected) ||
        (!!w.rejected === !!blocked.rejected && tighter(w, blocked))) blocked = w;
    }
    const n = used(w);
    if (n === null) { incomplete = true; continue; }
    if (!tightest || tighter(w, tightest)) tightest = w;
    const left = clampQuotaPercent(100 - n);
    if (selected ? selected.some(s => s.key === w.key) && (!lowest || tighter(w, lowest))
      : remain === null || left < remain) {
      lowest = w;
      remain = left;
    }
  }
  return { live, lowest: incomplete ? null : lowest, incomplete, tight: blocked ?? (incomplete ? null : tightest),
    reason: blocked && quotaBlock(blocked), until: blocked && Number.isFinite(until) ? until : null,
    remain: incomplete ? null : remain, recommend: blocked || incomplete ? null : remain };
}

export function quotaDecision<T extends AdviceWindow>(ws: readonly T[], now: number) {
  return decideLiveWindows(liveQuotaWindows(ws, now));
}

export type UnifiedQuotaWindowKind = 'session' | 'weekly' | 'scoped' | 'monthly' | 'credit' | 'balance';

export type QuotaUnavailableReason =
  | 'unsupported'
  | 'custom_base_url'
  | 'vm_unsupported'
  | 'no_data'
  | 'expired'
  | 'invalid_limit';

/** 统一额度窗口：种类、名称、已用百分比、重置时间、采样时间、严重度、不可用原因 */
export interface UnifiedQuotaWindow {
  key: string;
  /** 窗口种类 */
  kind: UnifiedQuotaWindowKind;
  /** 展示名称：5h / 本周 / 本月 / 今日 / 积分 / 模型名 / 余额 */
  label: string;
  /** 已用百分比 0–100，不额外取整；按量余额类无百分比时为 null */
  usedPercent: number | null;
  /** 重置时间（Unix 毫秒）；无重置时间为 null */
  resetsAt: number | null;
  /** 采样时间（Unix 毫秒）；未知为 null */
  sampledAt: number | null;
  /** 严重度（统一由 quotaSeverity 计算；余额告急为 critical） */
  severity: UsageSeverity;
  /** 明确拒绝与达到红色阈值是不同的状态。 */
  rejected: boolean;
  /** 不可用原因（可用窗口为 null）；expired 表示已到重置时间、数字待确认，由使用方决定隐藏还是提示 */
  unavailableReason: QuotaUnavailableReason | null;
  /** 可选分组（Antigravity 模型组、Codex 多限额组） */
  group?: string;
  /** 窗口时长（毫秒，用于账本分类与 Codex 窗口识别） */
  windowMs?: number;
  /** 替代百分比的展示值（如 Kiro「used / limit」） */
  value?: string;
  /** Claude scoped 允许占每周限额的百分比 */
  allowance?: number | null;
  /** Claude weekly 各模型占用占比 */
  shares?: { model: string; percent: number }[];
  /** DeepSeek 钱包币种与余额 */
  currency?: string;
  amount?: number;
}

export type UnifiedQuotaFamily = AccountFamily | 'kiro';

export type QuotaDetail =
  | { kind: 'kiro'; balance: KiroBalance }
  | { kind: 'codebuddy'; credits: CodeBuddyCredits }
  | { kind: 'dsh'; balance: DshQuota };

export interface UnifiedQuotaSnapshot {
  detail?: QuotaDetail;
  family: UnifiedQuotaFamily;
  windows: UnifiedQuotaWindow[];
  /** 采样时间（Unix 毫秒）；无有效样本为 null */
  sampledAt: number | null;
  /** 整体不可用原因（有可用窗口时为 null） */
  unavailableReason: QuotaUnavailableReason | null;
}

export const QUOTA_FIVE_HOURS_MS = 5 * 3_600_000;
export const QUOTA_WEEK_MS = 7 * 24 * 3_600_000;

/** 窗口重置时间是否已过期（≤ now） */
export function isQuotaWindowExpired(resetsAt: number | null | undefined, now: number): boolean {
  return typeof resetsAt === 'number' && Number.isFinite(resetsAt) && resetsAt <= now;
}

/** 过滤掉重置时间已过期（≤ now）的窗口 */
export function dropExpiredQuotaWindows<T extends { resetsAt?: number | null }>(windows: readonly T[], now: number): T[] {
  return windows.filter((w) => !isQuotaWindowExpired(w.resetsAt, now));
}

/** 窗口名统一短写：5 小时 → 5h，本周 / 每周 → 7d */
export function shortQuotaWindowLabel(label: string): string {
  const t = label.replace(/\s+/g, '');
  if (t === '5h' || t === '5小时') return '5h';
  if (t === '本周' || t === '每周') return '7d';
  return label;
}

/** Codex 窗口时长 → 友好名称：300 →「5 小时」、10080 →「每周」、其余按分钟 / 小时 / 天 */
export function codexWindowLabel(windowMins: number | null, slot: 'primary' | 'secondary'): string {
  if (windowMins == null || !Number.isFinite(windowMins) || windowMins <= 0) {
    return slot === 'primary' ? '5 小时' : '每周';
  }
  if (windowMins === 300) return '5 小时';
  if (windowMins === 10080) return '每周';
  if (windowMins < 60) return `${Math.round(windowMins)} 分钟`;
  if (windowMins < 1440) {
    const h = windowMins / 60;
    return `${Number.isInteger(h) ? h : Number(h.toFixed(1))} 小时`;
  }
  const d = windowMins / 1440;
  return `${Number.isInteger(d) ? d : Number(d.toFixed(1))} 天`;
}

/** 上游 Codex 限额协议的默认主分组 limitId */
export const CODEX_DEFAULT_LIMIT_ID = 'codex';

/** Codex 默认主限额分组标识（非额外模型配额组） */
export function isCodexDefaultLimit(value: string | null | undefined): boolean {
  return (value ?? '').trim().toLowerCase() === CODEX_DEFAULT_LIMIT_ID;
}

/** Codex 窗口分类（账本与统一窗口共用）：≤300m 为 session，≥10080m 为 weekly，其余按槽位 */
export function classifyCodexWindow(
  windowMins: number | null | undefined,
  slot: 'primary' | 'secondary',
): { kind: 'session' | 'weekly'; windowMs: number } {
  if (typeof windowMins === 'number' && Number.isFinite(windowMins) && windowMins > 0) {
    const kind: 'session' | 'weekly' =
      windowMins <= 300 ? 'session' : windowMins >= 10080 ? 'weekly' : slot === 'primary' ? 'session' : 'weekly';
    return { kind, windowMs: Math.round(windowMins * 60_000) };
  }
  return slot === 'primary'
    ? { kind: 'session', windowMs: QUOTA_FIVE_HOURS_MS }
    : { kind: 'weekly', windowMs: QUOTA_WEEK_MS };
}

/** Antigravity 窗口分类与展示名：现行上游只给 5h 和 weekly，其余写法按含义归入同一类 */
export function classifyAgyWindow(window: string): {
  kind: 'session' | 'weekly' | 'scoped';
  label: string;
  windowMs: number | null;
  rank: number;
} {
  const w = window.trim().toLowerCase();
  if (w === '5h' || w === 'five_hour' || w === 'session') {
    return { kind: 'session', label: '5h', windowMs: QUOTA_FIVE_HOURS_MS, rank: 0 };
  }
  if (w === 'seven_day' || /week|7d/.test(w)) {
    return { kind: 'weekly', label: '本周', windowMs: QUOTA_WEEK_MS, rank: 1 };
  }
  return { kind: 'scoped', label: window, windowMs: null, rank: 2 };
}

/** 看板窗口筛选：5h 在前、7d 在后，只留这两档 */
export function pickSessionAndWeekWindows<T extends { label: string }>(windows: readonly T[]): T[] {
  const pick = (short: string) => windows.find((w) => shortQuotaWindowLabel(w.label) === short);
  return [pick('5h'), pick('7d')].filter((w): w is T => !!w);
}

/** Antigravity 看板窗口筛选：只看 Gemini 组，没有则取第一组，再留 5h + 7d */
export function selectAgyBoardWindows<T extends { label: string; group?: string }>(windows: readonly T[]): T[] {
  const group = windows.find((w) => /gemini/i.test(w.group ?? ''))?.group ?? windows[0]?.group;
  return pickSessionAndWeekWindows(windows.filter((w) => w.group === group));
}

/** Codex 看板窗口筛选：只看第一个限额分组，再留 5h + 7d */
export function selectCodexBoardWindows<T extends { label: string; group?: string }>(windows: readonly T[]): T[] {
  return pickSessionAndWeekWindows(windows.filter((w) => w.group === windows[0]?.group));
}
