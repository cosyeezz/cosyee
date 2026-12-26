import { describe, expect, it } from 'vitest';
import type { AgyQuota, CodeBuddyAccountEntry, CodexQuota, DshQuota, KiroBalance, UsageInfo } from '@cosyee/shared';
import {
  agyQuotaToUnified,
  claudeQuotaToUnified,
  codebuddyQuotaToUnified,
  codexQuotaToUnified,
  dshQuotaToUnified,
  kiroQuotaToUnified,
  mergeCodexQuotaByTime,
  piQuotaToUnified,
  unifiedToUsageInfo,
} from './quota.js';
import { codebuddyUsage, dropExpiredWindows, kiroUsage } from './quotaWindows.js';
import { parseQuota as parseAgyRaw } from './agy-status.js';
import { agyQuotaToUsage, parseUsage, parseCodexUsage } from '../usage.js';

const NOW = 1_760_000_000_000;
const H = 3_600_000;
const D = 24 * H;

describe('七类原始额度 → 统一额度窗口对照与边界', () => {
  it('1. Claude：合成原始数据转换前后对照（名称/数字/顺序不变，阈值统一 75/90）', () => {
    const raw = {
      rate_limits: {
        limits: [
          { kind: 'session', percent: 74, resets_at: Math.floor((NOW + 2 * H) / 1000) },
          { kind: 'weekly_all', percent: 75, resets_at: Math.floor((NOW + 5 * D) / 1000) },
          { kind: 'weekly_scoped', percent: 90, scope: { model: { display_name: 'Opus' } }, resets_at: null },
        ],
        weekly_scoped_shares: [{ limit_index: 2, used_percent_of_weekly: 15, allowance_percent_of_weekly: 50 }],
      },
    };
    const parsed: UsageInfo | null = parseUsage(raw, NOW);
    expect(parsed).not.toBeNull();
    expect(parsed!.limits.map((l) => [l.kind, l.percent, l.severity])).toEqual([
      ['session', 74, 'normal'],
      ['weekly', 75, 'warning'],
      ['scoped', 90, 'critical'],
    ]);

    const unified = claudeQuotaToUnified(parsed, NOW);
    expect(unified.unavailableReason).toBeNull();
    expect(unified.sampledAt).toBe(NOW);
    expect(unified.windows.map((w) => [w.kind, w.label, w.usedPercent, w.severity, w.resetsAt])).toEqual([
      ['session', '5h', 74, 'normal', NOW + 2 * H],
      ['weekly', '本周', 75, 'warning', NOW + 5 * D],
      ['scoped', 'Opus', 90, 'critical', null],
    ]);
    expect(unified.windows[1]!.shares).toEqual([{ model: 'Opus', percent: 15 }]);
    expect(unified.windows[2]!.allowance).toBe(50);
  });

  it('Claude：上游明确拒绝或告警时，低百分比也保留红黄；数字不取整，到点窗口保留并标 expired', () => {
    const parsed = parseUsage({ rate_limits: { limits: [
      { kind: 'session', percent: 42, severity: 'critical' }, { kind: 'weekly_all', percent: 42, severity: 'warning' },
    ] } }, NOW);
    expect(parsed!.limits.map((l) => l.severity)).toEqual(['critical', 'warning']);
    expect(claudeQuotaToUnified(parsed, NOW).windows.map((w) => w.severity)).toEqual(['critical', 'warning']);

    const mixed = claudeQuotaToUnified({ at: NOW, limits: [
      { kind: 'session', percent: 42.6, severity: 'normal', resetsAt: null },
      { kind: 'weekly', percent: 98, severity: 'critical', resetsAt: NOW },
    ] }, NOW);
    expect(mixed.windows.map((w) => [w.label, w.usedPercent, w.unavailableReason])).toEqual([['5h', 42.6, null], ['本周', 98, 'expired']]);
    expect(mixed.unavailableReason).toBeNull();
  });

  it('2. Kiro：合成原始数据转换前后对照（旧 80/100 统一为 75/90；过期/无效上限/VM 返回原因）', () => {
    const bal: KiroBalance = { subscription: 'Kiro Pro', used: 75, limit: 100, resetsAt: NOW + 10 * D };
    const unified = kiroQuotaToUnified(bal, NOW);
    expect(unified.unavailableReason).toBeNull();
    expect(unified.windows).toMatchObject([{
      kind: 'monthly',
      label: '本月',
      usedPercent: 75,
      severity: 'warning',
      resetsAt: NOW + 10 * D,
      value: '75 / 100',
    }]);

    // 兼容 quotaWindows.kiroUsage 数字/名称/严重度一致
    expect(kiroUsage(bal, NOW)).toEqual({
      at: NOW,
      limits: [{ kind: 'scoped', model: '本月', percent: 75, severity: 'warning', resetsAt: NOW + 10 * D }],
    });

    // 边界：89 warning, 90 critical, 100 critical
    expect(kiroQuotaToUnified({ ...bal, used: 89 }, NOW).windows[0]?.severity).toBe('warning');
    expect(kiroQuotaToUnified({ ...bal, used: 90 }, NOW).windows[0]?.severity).toBe('critical');
    expect(kiroQuotaToUnified({ ...bal, used: 100 }, NOW).windows[0]?.severity).toBe('critical');

    // 无数据 / 无效上限 / 过期 / 重置时间缺失 / 虚拟机不支持
    expect(kiroQuotaToUnified(null, NOW).unavailableReason).toBe('no_data');
    expect(kiroQuotaToUnified({ ...bal, limit: 0 }, NOW).unavailableReason).toBe('invalid_limit');
    expect(kiroQuotaToUnified({ ...bal, resetsAt: NOW - 1 }, NOW).unavailableReason).toBe('expired');
    expect(kiroQuotaToUnified({ ...bal, resetsAt: null }, NOW).windows[0]?.resetsAt).toBeNull();
    expect(kiroQuotaToUnified(bal, NOW, { vm: true }).unavailableReason).toBe('vm_unsupported');
  });

  it('3. Antigravity：合成原始数据转换前后对照（5h 在前 weekly 在后，到点标 expired，阈值 75/90）', () => {
    const raw = {
      response: {
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { window: 'weekly', remainingFraction: 0.1, resetTime: new Date(NOW + 4 * D).toISOString() },
              { window: '5h', remainingFraction: 0.25, resetTime: new Date(NOW + 3 * H).toISOString() },
            ],
          },
          {
            displayName: 'Claude and GPT models',
            buckets: [
              { window: '5h', remainingFraction: 0.26, resetTime: new Date(NOW - 1000).toISOString() },
              { window: 'weekly', remainingFraction: 0.11, resetTime: null },
            ],
          },
        ],
      },
    };
    const agy: AgyQuota | null = parseAgyRaw(raw, NOW);
    expect(agy).not.toBeNull();
    // parseQuota 本身已改用统一 75/90 阈值，且 5h 在前 weekly 在后
    expect(agy!.groups[0]!.buckets.map((b) => [b.window, b.percent, b.severity])).toEqual([
      ['5h', 75, 'warning'],
      ['weekly', 90, 'critical'],
    ]);

    const unified = agyQuotaToUnified(agy, NOW);
    expect(unified.unavailableReason).toBeNull();
    // 到点的窗口（Claude · GPT 5h）保留并标 expired，由使用方决定隐藏还是提示
    expect(unified.windows.map((w) => [w.group, w.kind, w.label, w.usedPercent, w.severity, w.resetsAt, w.unavailableReason])).toEqual([
      ['Gemini', 'session', '5h', 75, 'warning', NOW + 3 * H, null],
      ['Gemini', 'weekly', '本周', 90, 'critical', NOW + 4 * D, null],
      ['Claude · GPT', 'session', '5h', 74, 'normal', NOW - 1000, 'expired'],
      ['Claude · GPT', 'weekly', '本周', 89, 'warning', null, null],
    ]);

    // 不重排、不取整；换算成 UsageInfo 时周窗口按同一分类
    const bucket = (window: string, percent: number) => ({ window, percent, severity: 'normal' as const, resetsAt: null });
    const kept: AgyQuota = { at: NOW, groups: [{ name: 'G', buckets: [bucket('weekly', 22.5), bucket('5h', 12), bucket('rolling_week', 1)] }] };
    expect(agyQuotaToUnified(kept, NOW).windows.map((w) => [w.label, w.usedPercent])).toEqual([['本周', 22.5], ['5h', 12], ['本周', 1]]);
    expect(agyQuotaToUsage(kept).limits.map((l) => l.kind)).toEqual(['weekly', 'session', 'weekly']);
  });

  it('Agy 和 Codex 夹取越界百分比，忽略非有限数', () => {
    const values = [-2, 103, Infinity, NaN];
    const buckets = values.map(percent => ({ percent, severity: 'normal' as const, window: '5h', resetsAt: null }));
    const groups = values.map((usedPercent, i) => ({ limitId: String(i), secondary: null,
      primary: { usedPercent, resetsAt: null, windowMins: 300 } }));
    expect(agyQuotaToUnified({ at: NOW, groups: [{ name: 'G', buckets }] }, NOW).windows.map(w => w.usedPercent)).toEqual([0, 100]);
    expect(codexQuotaToUnified({ fetchedAt: NOW, groups }, NOW).windows.map(w => w.usedPercent)).toEqual([0, 100]);
  });

  it('4. Codex：合成原始数据转换前后对照 + 按时间合并（旧时间不覆盖新时间）', () => {
    const raw = {
      rateLimitsByLimitId: {
        codex: {
          limitId: 'codex',
          planType: 'plus',
          primary: { usedPercent: 75, windowDurationMins: 300, resetsAt: Math.floor((NOW + 2 * H) / 1000) },
          secondary: { usedPercent: 90, windowDurationMins: 10080, resetsAt: Math.floor((NOW + 5 * D) / 1000) },
        },
        spark: {
          limitId: 'spark',
          limitName: 'Spark',
          primary: { usedPercent: 74, windowDurationMins: 60, resetsAt: null },
          secondary: null,
        },
      },
    };
    const usage = parseCodexUsage(raw, NOW);
    expect(usage?.limits.map((l) => [l.kind, l.percent, l.severity])).toEqual([
      ['session', 75, 'warning'],
      ['weekly', 90, 'critical'],
      ['scoped', 74, 'normal'],
    ]);

    const merged = mergeCodexQuotaByTime(null, raw, NOW);
    expect(merged).not.toBeNull();
    // 更早的推送不覆盖已有快照
    const stale = mergeCodexQuotaByTime(
      merged,
      { rateLimits: { limitId: 'codex', primary: { usedPercent: 10, windowDurationMins: 300 } } },
      NOW - 1000,
    );
    expect(stale).toBe(merged);
    expect(mergeCodexQuotaByTime(merged, { rateLimits: { limitId: 'codex', primary: { usedPercent: 10, windowDurationMins: 300 } } }, NOW)).toBe(merged);
    // 更新的推送按 limitId 合并，不丢弃 spark 组
    const updated = mergeCodexQuotaByTime(
      merged,
      { rateLimits: { limitId: 'codex', primary: { usedPercent: 89, windowDurationMins: 300, resetsAt: Math.floor((NOW + 3 * H) / 1000) } } },
      NOW + 5000,
    );
    expect(updated!.groups.map((g) => g.limitId)).toEqual(['codex', 'spark']);
    expect(updated!.groups[0]!.primary?.usedPercent).toBe(89);
    expect(updated!.groups[0]!.secondary?.usedPercent).toBe(90);

    expect(codexQuotaToUnified(updated, NOW + 4 * H).windows.map((w) => [w.label, w.unavailableReason])).toEqual([
      ['5 小时', 'expired'], ['每周', null], ['1 小时', null],
    ]);
    const unified = codexQuotaToUnified(updated, NOW);
    expect(unified.windows.map((w) => [w.group, w.kind, w.label, w.usedPercent, w.severity])).toEqual([
      ['codex', 'session', '5 小时', 89, 'warning'],
      ['codex', 'weekly', '每周', 90, 'critical'],
      ['Spark', 'scoped', '1 小时', 74, 'normal'],
    ]);
  });

  it('5. CodeBuddy：合成原始数据转换前后对照（今日切片排最前、到点模型保留并标记，看板接口去掉）', () => {
    const entry: Pick<CodeBuddyAccountEntry, 'credits' | 'quota'> = {
      credits: {
        credits: 200,
        total: 1000,
        used: 800,
        at: NOW,
        groups: [
          { kind: 'plan_base', name: '套餐基础积分', total: 500, used: 370, remain: 130, resetsAt: NOW + 10 * D },
          { kind: 'slice:daily', name: '今日切片额度', total: 100, used: 90, remain: 10, resetsAt: NOW + 5 * H },
        ],
      },
      quota: [
        { model: 'glm-5', percent: 75, resetAt: NOW + H, at: NOW },
        { model: 'expired-m', percent: 100, resetAt: NOW - 1, at: NOW - 5000 },
        { model: 'frac', percent: 74.5, resetAt: null, at: NOW },
      ],
    };

    const detail = codebuddyQuotaToUnified(entry, NOW, { mode: 'detail' });
    expect(detail.windows.map((w) => [w.kind, w.label, w.usedPercent, w.severity])).toEqual([
      ['credit', '今日', 90, 'critical'],
      ['credit', '套餐', 74, 'normal'],
      ['scoped', 'glm-5', 75, 'warning'],
      ['scoped', 'expired-m', 100, 'critical'],
      ['scoped', 'frac', 74.5, 'normal'],
    ]);
    expect(detail.windows.map((w) => w.unavailableReason)).toEqual([null, null, null, 'expired', null]);
    expect(codebuddyUsage({ quota: [entry.quota![1]!] }, NOW)).toBeNull();

    const briefUsage = codebuddyUsage(entry, NOW);
    expect(briefUsage?.limits.map((l) => [l.model, l.percent, l.severity])).toEqual([
      ['今日', 90, 'critical'],
      ['glm-5', 75, 'warning'],
      ['frac', 75, 'warning'],
    ]);
  });

  it('账号额度接口：返回时间是读取时刻，今日切片到点后先保留、再由 dropExpiredWindows 去掉', () => {
    const sliced: Pick<CodeBuddyAccountEntry, 'credits' | 'quota'> = { credits: { credits: 1, total: 2, used: 1, at: NOW - 300,
      groups: [{ kind: 'slice:daily', name: '今日切片额度', total: 2, used: 1, remain: 1, resetsAt: NOW }] }, quota: [] };
    const usage = codebuddyUsage(sliced, NOW);
    expect(usage).toEqual({ at: NOW, limits: [{ kind: 'scoped', model: '今日', percent: 50, severity: 'normal', resetsAt: NOW }] });
    expect(dropExpiredWindows(usage, NOW)).toEqual({ at: NOW, limits: [] });
    expect(codebuddyQuotaToUnified(sliced, NOW).unavailableReason).toBe('expired');
    expect(codebuddyUsage({ quota: [{ model: 'M', percent: 0, resetAt: null, at: NOW - 200 }] }, NOW)?.at).toBe(NOW);
  });

  it('6. DeepSeek：按量钱包余额、耗尽告急与自定义地址', () => {
    const okQ: DshQuota = {
      wallets: [{ currency: 'CNY', total: 12.5, granted: 2.5, toppedUp: 10 }],
      available: true,
      fetchedAt: NOW,
    };
    const ok = dshQuotaToUnified({ quota: okQ, baseUrl: null });
    expect(ok.unavailableReason).toBeNull();
    expect(ok.windows).toMatchObject([{
      kind: 'balance',
      label: '余额',
      usedPercent: null,
      resetsAt: null,
      sampledAt: NOW,
      severity: 'normal',
      currency: 'CNY',
      amount: 12.5,
    }]);

    const low = dshQuotaToUnified({ ...okQ, available: false });
    expect(low.windows[0]?.severity).toBe('critical');
    expect(dshQuotaToUnified({ quota: okQ, baseUrl: 'https://proxy.example.com' }).unavailableReason).toBe('custom_base_url');
    expect(dshQuotaToUnified(null).unavailableReason).toBe('no_data');
  });

  it('7. Pi：无官方额度接口返回 unsupported', () => {
    expect(piQuotaToUnified()).toEqual({
      family: 'pi',
      windows: [],
      sampledAt: null,
      unavailableReason: 'unsupported',
    });
  });

  it('无数据、全部过期与缺失重置时间边界', () => {
    expect(claudeQuotaToUnified(null, NOW).unavailableReason).toBe('no_data');
    expect(claudeQuotaToUnified({ at: NOW, limits: [{ kind: 'session', percent: 50, severity: 'normal', resetsAt: NOW - 1 }] }, NOW).unavailableReason).toBe('expired');
    expect(agyQuotaToUnified(null, NOW).unavailableReason).toBe('no_data');
    expect(codexQuotaToUnified(null, NOW).unavailableReason).toBe('no_data');
    expect(codebuddyQuotaToUnified(null, NOW).unavailableReason).toBe('no_data');

    const dropped = dropExpiredWindows({
      at: NOW,
      limits: [
        { kind: 'session', percent: 80, severity: 'warning', resetsAt: NOW },
        { kind: 'weekly', percent: 50, severity: 'normal', resetsAt: null },
      ],
    }, NOW);
    expect(dropped?.limits.map((l) => l.kind)).toEqual(['weekly']);
    expect(unifiedToUsageInfo(piQuotaToUnified(), NOW)).toBeNull();
  });
});
