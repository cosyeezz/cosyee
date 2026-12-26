// 七类账号原始额度 → 统一额度窗口（UnifiedQuotaSnapshot / UnifiedQuotaWindow）纯函数。
// 窗口分类、排序、过期隐藏、Codex 按时间合并的现有行为不变；严重度统一使用 @cosyee/shared 的 quotaSeverity（75% 黄 / 90% 红）。
import type {
  AgyQuota,
  CodeBuddyAccountEntry,
  CodexQuota,
  DshQuota,
  KiroBalance,
  UnifiedQuotaSnapshot,
  UnifiedQuotaWindow,
  UsageInfo,
  UsageLimit,
} from '@cosyee/shared';
import {
  clampQuotaPercent,
  classifyAgyWindow,
  classifyCodexWindow,
  codexWindowLabel,
  isCodexDefaultLimit,
  isQuotaWindowExpired,
  QUOTA_FIVE_HOURS_MS,
  QUOTA_WEEK_MS,
  quotaSeverity,
} from '@cosyee/shared';
import { mergeCodexQuota } from './codex-status.js';

const fmtNum = (n: number): string => (Number.isInteger(n) ? String(n) : String(Number(n.toFixed(1))));

const CREDIT_LABEL: Record<string, string> = {
  plan_base: '套餐',
  plan_bonus: '赠送',
  benefit: '奖励',
  addon: '加购',
};

function creditGroupLabel(name: string, kind: string): string {
  return CREDIT_LABEL[kind] ?? (name.replace(/积分/g, '').trim().slice(0, 2) || kind);
}

const isSliceGroup = (g: { kind: string }) => g.kind.startsWith('slice');

/** 1. Claude 订阅：UsageInfo → 统一额度窗口（保持原顺序、过滤已过期窗口） */
export function claudeQuotaToUnified(info: UsageInfo | null | undefined, now = Date.now()): UnifiedQuotaSnapshot {
  if (!info || !Array.isArray(info.limits) || !info.limits.length) {
    return { family: 'claude', windows: [], sampledAt: info && Number.isFinite(info.at) ? info.at : null, unavailableReason: 'no_data' };
  }
  const sampledAt = Number.isFinite(info.at) ? info.at : null;
  let validCount = 0;
  const windows: UnifiedQuotaWindow[] = [];
  info.limits.forEach((l, i) => {
    if (!l || typeof l.percent !== 'number' || !Number.isFinite(l.percent)) return;
    validCount++;
    const resetsAt = typeof l.resetsAt === 'number' && Number.isFinite(l.resetsAt) ? l.resetsAt : null;
    if (isQuotaWindowExpired(resetsAt, now)) return;
    const usedPercent = clampQuotaPercent(l.percent);
    const label = l.kind === 'session' ? '5h' : l.kind === 'weekly' ? '本周' : (l.model ?? '模型');
    windows.push({
      key: `${l.kind}:${l.model ?? ''}:${i}`,
      kind: l.kind,
      label,
      usedPercent,
      resetsAt,
      sampledAt,
      severity: quotaSeverity(usedPercent),
      unavailableReason: null,
      ...(l.kind === 'session' ? { windowMs: QUOTA_FIVE_HOURS_MS } : l.kind === 'weekly' ? { windowMs: QUOTA_WEEK_MS } : {}),
      ...(l.kind === 'scoped' && l.allowance !== undefined ? { allowance: l.allowance } : {}),
      ...(l.kind === 'weekly' && l.shares !== undefined ? { shares: l.shares } : {}),
    });
  });
  return {
    family: 'claude',
    windows,
    sampledAt,
    unavailableReason: windows.length ? null : validCount > 0 ? 'expired' : 'no_data',
  };
}

/** 2. Kiro 月度额度：KiroBalance → 统一额度窗口 */
export function kiroQuotaToUnified(
  bal: KiroBalance | null | undefined,
  now = Date.now(),
  opts?: { vm?: boolean; sampledAt?: number | null },
): UnifiedQuotaSnapshot {
  const sampledAt = opts?.sampledAt !== undefined ? opts.sampledAt : (bal ? now : null);
  if (opts?.vm) {
    return { family: 'kiro', windows: [], sampledAt: null, unavailableReason: 'vm_unsupported' };
  }
  if (!bal) {
    return { family: 'kiro', windows: [], sampledAt: null, unavailableReason: 'no_data' };
  }
  if (!Number.isFinite(bal.used) || bal.used < 0 || !Number.isFinite(bal.limit) || bal.limit <= 0) {
    return { family: 'kiro', windows: [], sampledAt, unavailableReason: 'invalid_limit' };
  }
  const resetsAt = typeof bal.resetsAt === 'number' && Number.isFinite(bal.resetsAt) ? bal.resetsAt : null;
  if (isQuotaWindowExpired(resetsAt, now)) {
    return { family: 'kiro', windows: [], sampledAt, unavailableReason: 'expired' };
  }
  const usedPercent = clampQuotaPercent((bal.used / bal.limit) * 100);
  return {
    family: 'kiro',
    sampledAt,
    unavailableReason: null,
    windows: [{
      key: 'kiro',
      kind: 'monthly',
      label: '本月',
      usedPercent,
      resetsAt,
      sampledAt,
      severity: quotaSeverity(usedPercent),
      unavailableReason: null,
      value: `${fmtNum(bal.used)} / ${fmtNum(bal.limit)}`,
    }],
  };
}

/** 3. Antigravity：AgyQuota → 统一额度窗口（按组顺序、组内 5h 在前 weekly 在后、过滤过期） */
export function agyQuotaToUnified(quota: AgyQuota | null | undefined, now = Date.now()): UnifiedQuotaSnapshot {
  if (!quota || !Array.isArray(quota.groups) || !quota.groups.length) {
    return { family: 'agy', windows: [], sampledAt: quota && Number.isFinite(quota.at) ? quota.at : null, unavailableReason: 'no_data' };
  }
  const sampledAt = Number.isFinite(quota.at) ? quota.at : null;
  let validCount = 0;
  const windows: UnifiedQuotaWindow[] = [];
  for (const g of quota.groups) {
    const sorted = [...(g.buckets ?? [])].sort(
      (a, b) => classifyAgyWindow(a.window).rank - classifyAgyWindow(b.window).rank,
    );
    for (const b of sorted) {
      if (typeof b.percent !== 'number' || !Number.isFinite(b.percent)) continue;
      validCount++;
      const resetsAt = typeof b.resetsAt === 'number' && Number.isFinite(b.resetsAt) ? b.resetsAt : null;
      if (isQuotaWindowExpired(resetsAt, now)) continue;
      const cls = classifyAgyWindow(b.window);
      const usedPercent = clampQuotaPercent(b.percent);
      windows.push({
        key: `${g.name}:${b.window}`,
        kind: cls.kind,
        label: cls.label,
        usedPercent,
        resetsAt,
        sampledAt,
        severity: quotaSeverity(usedPercent),
        unavailableReason: null,
        group: g.name,
        ...(cls.windowMs !== null ? { windowMs: cls.windowMs } : {}),
      });
    }
  }
  return {
    family: 'agy',
    windows,
    sampledAt,
    unavailableReason: windows.length ? null : validCount > 0 ? 'expired' : 'no_data',
  };
}

/** Codex 按时间合并：旧时间戳不覆盖已有的较新快照，其余保持按 limitId 合并组和 planType */
export function mergeCodexQuotaByTime(
  prev: CodexQuota | null,
  update: unknown,
  at = Date.now(),
): CodexQuota | null {
  if (prev && Number.isFinite(prev.fetchedAt) && at < prev.fetchedAt) return prev;
  return mergeCodexQuota(prev, update, at);
}

/** 4. Codex：CodexQuota → 统一额度窗口（按组顺序、primary 在前 secondary 在后、过滤过期） */
export function codexQuotaToUnified(quota: CodexQuota | null | undefined, now = Date.now()): UnifiedQuotaSnapshot {
  if (!quota || !Array.isArray(quota.groups) || !quota.groups.length) {
    return { family: 'codex', windows: [], sampledAt: quota && Number.isFinite(quota.fetchedAt) ? quota.fetchedAt : null, unavailableReason: 'no_data' };
  }
  const sampledAt = Number.isFinite(quota.fetchedAt) ? quota.fetchedAt : null;
  const multi = quota.groups.length > 1;
  let validCount = 0;
  const windows: UnifiedQuotaWindow[] = [];
  for (const g of quota.groups) {
    const rawGroup = g.limitName?.trim() || g.limitId;
    const group = multi || (g.limitName && !isCodexDefaultLimit(g.limitName)) ? rawGroup : undefined;
    const slots: ReadonlyArray<readonly ['primary' | 'secondary', typeof g.primary]> = [
      ['primary', g.primary],
      ['secondary', g.secondary],
    ];
    for (const [slot, w] of slots) {
      if (!w || typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent)) continue;
      validCount++;
      const resetsAt = typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt) ? w.resetsAt : null;
      if (isQuotaWindowExpired(resetsAt, now)) continue;
      const cls = classifyCodexWindow(w.windowMins, slot);
      const usedPercent = clampQuotaPercent(w.usedPercent);
      windows.push({
        key: `${g.limitId}:${slot}`,
        kind: !isCodexDefaultLimit(g.limitId) ? 'scoped' : cls.kind,
        label: codexWindowLabel(w.windowMins, slot),
        usedPercent,
        resetsAt,
        sampledAt,
        severity: quotaSeverity(usedPercent),
        unavailableReason: null,
        windowMs: cls.windowMs,
        ...(group ? { group } : {}),
      });
    }
  }
  return {
    family: 'codex',
    windows,
    sampledAt,
    unavailableReason: windows.length ? null : validCount > 0 ? 'expired' : 'no_data',
  };
}

/** 5. CodeBuddy：积分 + 按模型观测额度 → 统一额度窗口（今日切片排最前，过滤已过期模型窗口） */
export function codebuddyQuotaToUnified(
  entry: Pick<CodeBuddyAccountEntry, 'credits' | 'quota'> | null | undefined,
  now = Date.now(),
  opts?: { mode?: 'detail' | 'brief' },
): UnifiedQuotaSnapshot {
  if (!entry) {
    return { family: 'codebuddy', windows: [], sampledAt: null, unavailableReason: 'no_data' };
  }
  const mode = opts?.mode ?? 'detail';
  const c = entry.credits;
  const creditsAt = c && Number.isFinite(c.at) ? c.at : null;
  const creditWins: UnifiedQuotaWindow[] = [];
  let validCount = 0;

  if (mode === 'brief') {
    const slice = (c?.groups ?? []).find((g) => isSliceGroup(g) && g.total > 0);
    if (slice) {
      validCount++;
      const resetsAt = slice.resetsAt ?? null;
      if (!isQuotaWindowExpired(resetsAt, now)) {
        const usedPercent = clampQuotaPercent((slice.used / slice.total) * 100);
        creditWins.push({
          key: 'cr:today',
          kind: 'credit',
          label: '今日',
          usedPercent,
          resetsAt,
          sampledAt: creditsAt,
          severity: quotaSeverity(usedPercent),
          unavailableReason: null,
        });
      }
    } else if (c && c.total && c.total > 0) {
      validCount++;
      const usedPercent = clampQuotaPercent(((c.used ?? 0) / c.total) * 100);
      creditWins.push({
        key: 'cr:total',
        kind: 'credit',
        label: '积分',
        usedPercent,
        resetsAt: null,
        sampledAt: creditsAt,
        severity: quotaSeverity(usedPercent),
        unavailableReason: null,
      });
    }
  } else {
    const groups = (c?.groups ?? []).filter((g) => g.total > 0);
    if (groups.length) {
      const mapped = groups.map((g): UnifiedQuotaWindow => {
        validCount++;
        const usedPercent = clampQuotaPercent((g.used / g.total) * 100);
        const slice = isSliceGroup(g);
        return {
          key: `cr:${g.kind || g.name}`,
          kind: 'credit',
          label: slice ? '今日' : creditGroupLabel(g.name, g.kind),
          usedPercent,
          resetsAt: g.resetsAt ?? null,
          sampledAt: creditsAt,
          severity: quotaSeverity(usedPercent),
          unavailableReason: null,
        };
      }).filter((w) => !isQuotaWindowExpired(w.resetsAt, now));
      // 今日切片排最前，其余保持原序
      creditWins.push(...mapped.filter((w) => w.label === '今日'), ...mapped.filter((w) => w.label !== '今日'));
    } else if (c && c.total && c.total > 0) {
      validCount++;
      const usedPercent = clampQuotaPercent(((c.used ?? 0) / c.total) * 100);
      creditWins.push({
        key: 'cr:total',
        kind: 'credit',
        label: '积分',
        usedPercent,
        resetsAt: null,
        sampledAt: creditsAt,
        severity: quotaSeverity(usedPercent),
        unavailableReason: null,
      });
    }
  }

  const modelWins: UnifiedQuotaWindow[] = [];
  let maxObservedAt: number | null = null;
  for (const q of entry.quota ?? []) {
    if (typeof q.percent !== 'number' || !Number.isFinite(q.percent)) continue;
    validCount++;
    if (Number.isFinite(q.at) && (maxObservedAt === null || q.at > maxObservedAt)) maxObservedAt = q.at;
    if (isQuotaWindowExpired(q.resetAt, now)) continue;
    const usedPercent = clampQuotaPercent(q.percent);
    modelWins.push({
      key: `cb:${q.model}`,
      kind: 'scoped',
      label: q.model,
      usedPercent,
      resetsAt: q.resetAt ?? null,
      sampledAt: Number.isFinite(q.at) ? q.at : null,
      severity: quotaSeverity(usedPercent),
      unavailableReason: null,
    });
  }

  const windows = [...creditWins, ...modelWins];
  const sampledAt = creditsAt !== null && maxObservedAt !== null
    ? Math.max(creditsAt, maxObservedAt)
    : (creditsAt ?? maxObservedAt);
  return {
    family: 'codebuddy',
    windows,
    sampledAt,
    unavailableReason: windows.length ? null : validCount > 0 ? 'expired' : 'no_data',
  };
}

/** 6. DeepSeek (DSH)：按量钱包余额 → 统一额度窗口 */
export function dshQuotaToUnified(
  input: { quota?: DshQuota | null; baseUrl?: string | null } | DshQuota | null | undefined,
): UnifiedQuotaSnapshot {
  if (!input) {
    return { family: 'dsh', windows: [], sampledAt: null, unavailableReason: 'no_data' };
  }
  const hasWrapper = 'quota' in input || 'baseUrl' in input;
  const baseUrl = hasWrapper ? (input as { baseUrl?: string | null }).baseUrl : null;
  if (baseUrl) {
    return { family: 'dsh', windows: [], sampledAt: null, unavailableReason: 'custom_base_url' };
  }
  const q = hasWrapper ? (input as { quota?: DshQuota | null }).quota : (input as DshQuota);
  if (!q || !Array.isArray(q.wallets) || !q.wallets.length) {
    return { family: 'dsh', windows: [], sampledAt: q && Number.isFinite(q.fetchedAt) ? q.fetchedAt : null, unavailableReason: 'no_data' };
  }
  const sampledAt = Number.isFinite(q.fetchedAt) ? q.fetchedAt : null;
  const low = q.available === false || q.wallets.every((w) => w.total <= 0);
  const windows: UnifiedQuotaWindow[] = q.wallets.map((w) => ({
    key: `dsh:${w.currency}`,
    kind: 'balance',
    label: '余额',
    usedPercent: null,
    resetsAt: null,
    sampledAt,
    severity: low ? 'critical' : 'normal',
    unavailableReason: null,
    currency: w.currency,
    amount: w.total,
  }));
  return { family: 'dsh', windows, sampledAt, unavailableReason: null };
}

/** 7. Pi：无官方额度查询接口 */
export function piQuotaToUnified(): UnifiedQuotaSnapshot {
  return { family: 'pi', windows: [], sampledAt: null, unavailableReason: 'unsupported' };
}

/** 将统一快照转为兼容的 UsageInfo（供 /api/accounts/quota 等现有调用方使用） */
export function unifiedToUsageInfo(snapshot: UnifiedQuotaSnapshot, fallbackAt: number): UsageInfo | null {
  const limits: UsageLimit[] = [];
  for (const w of snapshot.windows) {
    if (w.usedPercent === null) continue;
    const base = { percent: w.usedPercent, severity: w.severity, resetsAt: w.resetsAt };
    if (w.kind === 'session') {
      limits.push({ kind: 'session', ...base });
    } else if (w.kind === 'weekly') {
      limits.push({ kind: 'weekly', ...base, ...(w.shares !== undefined ? { shares: w.shares } : {}) });
    } else {
      limits.push({ kind: 'scoped', model: w.label, ...base, ...(w.allowance !== undefined ? { allowance: w.allowance } : {}) });
    }
  }
  return limits.length ? { limits, at: snapshot.sampledAt ?? fallbackAt } : null;
}
