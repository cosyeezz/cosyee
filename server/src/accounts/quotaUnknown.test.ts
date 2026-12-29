import { expect, it } from 'vitest';
import { quotaFrom } from '../engine/adapters/claude/protocol.js';
import { parseQuota } from './agy-status.js';
import { mergeCodexQuota, parseCodexRateLimits } from './codex-status.js';
import { agy } from './sources/agy.js';
import { codex } from './sources/codex.js';
import { mergeClaudeEvent, parseUsage, quotaInfoToAgy, quotaInfoToUsage } from '../usage.js';
import { agyQuotaToUnified, claudeQuotaToUnified, codexQuotaToUnified, kiroQuotaToUnified } from './quota.js';
import { read } from './sources/validation.js';
import { claude } from './sources/claude.js';
import { suggestAccountByQuota } from './quotaAdvice.js';

it('Agy 本机和 VM、Codex RPC 和推送保留无百分比拒绝，不回填旧窗口', () => {
  const local = parseQuota({ response: { groups: [{ displayName: 'g', buckets: [{ window: '5h', rejected: true }, { window: 'weekly', remainingFraction: .9 }] }] } }, 1)!;
  const vm = quotaInfoToAgy({ account: { machine: 'local', type: 'agy', accountId: 'a' }, asOf: 1,
    windows: [{ id: 'g.5h', label: '5h', usedPercent: null, rejected: true }, { id: 'g.weekly', label: 'weekly', usedPercent: 10 }] })!;
  const update = { rateLimits: { primary: { severity: 'rejected' }, secondary: { usedPercent: 10 } } };
  const old = parseCodexRateLimits({ rateLimits: { primary: { usedPercent: 42 } } }, 1);
  for (const sample of [local, vm]) expect(sample.groups[0].buckets[0]).toMatchObject({ rejected: true });
  const rpc = parseCodexRateLimits(update, 2);
  expect(rpc?.groups[0].primary).toMatchObject({ rejected: true });
  for (const { windows } of [
    ...[local, vm].map(q => agyQuotaToUnified(agy.parseQuota!(q, null))),
    ...[rpc, mergeCodexQuota(old, update, 2)].map(q => codexQuotaToUnified(codex.parseQuota!(q!, null))),
  ]) {
    expect.soft(windows).toMatchObject([{ usedPercent: null, rejected: true, severity: 'critical' }, { usedPercent: 10 }]);
    expect.soft(suggestAccountByQuota('a', [{ id: 'b', canRun: true, querySucceeded: true, windows }], 3)).toBeNull();
  }
});

it('目标子窗口优先采用自身用量并从顶层补重置时间', () => {
  const next = mergeClaudeEvent(null, { type: 'rate_limit_event', rate_limit_info: {
    rateLimitType: 'five_hour', utilization: 0.8, resetsAt: 120, unifiedWindows: { five_hour: { utilization: 0.25 } },
  } }, 1);
  expect(next?.limits).toMatchObject([{ kind: 'session', percent: 25, resetsAt: 120_000 }]);
});

it('其他子窗口已更新仍补上缺席的顶层目标窗口', () => {
  const next = mergeClaudeEvent(null, { type: 'rate_limit_event', rate_limit_info: {
    rateLimitType: 'five_hour', utilization: 0.8, unifiedWindows: { seven_day: { utilization: 0.25 } },
  } }, 1);
  expect(next?.limits).toMatchObject([{ kind: 'weekly', percent: 25 }, { kind: 'session', percent: 80 }]);
});

it('指明五小时窗口的拒绝不扩散到周窗口', () => {
  const next = mergeClaudeEvent(null, { type: 'rate_limit_event', rate_limit_info: {
    rateLimitType: 'five_hour', status: 'rejected', unifiedWindows: { seven_day: { utilization: 0.25 } },
  } }, 1);
  expect(next?.limits.find(l => l.kind === 'session')?.rejected).toBe(true);
  expect(next?.limits.find(l => l.kind === 'weekly')).toMatchObject({ percent: 25, severity: 'normal' });
  expect(next?.limits.find(l => l.kind === 'weekly')?.rejected).not.toBe(true);
});

it('Codex 迟到推送只忽略旧周期窗口，完整读可改回', () => {
  const old = parseCodexRateLimits({ rateLimits: { primary: { rejected: true, resetsAt: 100 } } }, 1);
  const update = { rateLimits: { primary: { usedPercent: 10, resetsAt: 69 }, secondary: { usedPercent: 30 } } };
  expect(mergeCodexQuota(old, update, 2)?.groups[0]).toMatchObject({
    primary: { rejected: true, resetsAt: 100000 }, secondary: { usedPercent: 30 },
  });
  expect(parseCodexRateLimits(update, 2)?.groups[0].primary?.resetsAt).toBe(69000);
});

it('Agy 和 Codex 窗口显式拒绝经解析、观测白名单与统一投影仍可辨认', () => {
  const local = parseQuota({ response: { groups: [{ displayName: 'g', buckets: [{ window: '5h', remainingFraction: 0.58, status: 'rejected' }] }] } }, 1)!;
  const vm = quotaInfoToAgy({ account: { machine: 'local', type: 'agy', accountId: 'a' }, asOf: 1,
    windows: [{ id: 'g.5h', label: '5h', usedPercent: 42, rejected: true }] })!;
  for (const sample of [local, vm]) expect.soft(agyQuotaToUnified(agy.parseQuota!(sample, null)).windows[0]).toMatchObject({ rejected: true, severity: 'critical' });
  const limits = parseCodexRateLimits({ rateLimits: { primary: { usedPercent: 42, status: 'rejected' } } }, 1)!;
  expect(codexQuotaToUnified(codex.parseQuota!(limits, null)).windows[0]).toMatchObject({ rejected: true, severity: 'critical' });
});

it.each(['status', 'severity'])('VM 新旧形态保留 Claude 明确拒绝 %s', field => {
  const limit = { percent: 42, utilization: 42, [field]: 'rejected' };
  for (const rate_limits of [{ limits: [{ kind: 'session', ...limit }] }, { five_hour: limit }]) {
    const raw = { rate_limits };
    const vm = quotaInfoToUsage({ account: { machine: 'local', type: 'claude', accountId: 'a' }, asOf: 1, windows: quotaFrom(raw)! });
    expect(vm?.limits[0]).toMatchObject({ rejected: true, severity: 'critical', percent: 42 });
    expect(vm).toEqual(parseUsage(raw, 1));
  }
});

it.each(['limit', 'used', 'resetsAt'] as const)('Kiro 观测拒绝 %s 非有限值和数字字符串', field => {
  const info = { subscription: null, used: 80, limit: 100, resetsAt: 1000 };
  expect(kiroQuotaToUnified(info, 1).windows[0]?.usedPercent).toBe(80);
  for (const bad of [NaN, Infinity, -Infinity, 'not-a-number', '100']) {
    expect(read(() => claude.parseQuota!({ kind: 'kiro', info: { ...info, [field]: bad } }, null))).toBeUndefined();
  }
});

it.each([undefined, null, NaN, '13'])('未知百分比 %s 保留窗口，不能推荐', percent => {
  const info = parseUsage({ rate_limits: { limits: [{ kind: 'session', percent }, { kind: 'weekly_all', percent: 0 }] } }, 1)!;
  expect(info.limits.map(l => l.percent)).toEqual([null, 0]);
  expect(claude.parseQuota!({ kind: 'claude', info }, null)).toEqual({ kind: 'claude', info });
  const { windows } = claudeQuotaToUnified(info);
  expect(windows.map(w => w.usedPercent)).toEqual([null, 0]);
  expect(suggestAccountByQuota('a', [{ id: 'b', canRun: true, querySucceeded: true, windows }], 2)).toBeNull();
});
it('客体和旧 CLI 未知不丢窗口', () => {
  expect(quotaInfoToUsage({ account: { machine: 'local', type: 'claude', accountId: 'a' }, asOf: 1, windows: [{ id: 'session', label: '5h', usedPercent: null }] })?.limits[0].percent).toBeNull();
  expect(parseUsage({ rate_limits: { five_hour: {} } })?.limits[0].percent).toBeNull();
});
it('无百分比拒绝事件保留同周期数值，不继承上周期的余量', () => {
  const prev = parseUsage({ rate_limits: { limits: [{ kind: 'session', percent: 42, resets_at: 100 }] } }, 1);
  const update = (resetsAt: number) => mergeClaudeEvent(prev, { type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', status: 'rejected', resetsAt } }, 2);
  expect(update(100)?.limits[0]).toMatchObject({ percent: 42, rejected: true });
  expect(update(200)?.limits[0]).toMatchObject({ percent: null, rejected: true });
});

const eventUpdate = (reset: number | null, info: object, at = 2, rejected = true) => {
  const prev = parseUsage({ rate_limits: { limits: [{ kind: 'session', percent: 42, rejected, resets_at: reset }] } }, 1);
  return mergeClaudeEvent(prev, { type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', ...info } }, at)?.limits[0];
};

it.each([-30, 30])('周期偏差 %i 秒仍保留拒绝与数值', delta => {
  expect(eventUpdate(100, { resetsAt: 100 + delta })).toMatchObject({ percent: 42, rejected: true });
});
it('早 31 秒的旧周期允许无效，晚 31 秒不继承拒绝', () => {
  expect(eventUpdate(100, { resetsAt: 69, utilization: .3, status: 'allowed' })).toBeUndefined();
  expect(eventUpdate(100, { resetsAt: 131 })?.percent).toBeNull();
  expect(eventUpdate(100, { resetsAt: 131 })?.rejected).toBeFalsy();
});
it('首次补时间保留旧值；恰好到点无新时间不再继承', () => {
  expect.soft(eventUpdate(null, { resetsAt: 100 })).toMatchObject({ resetsAt: 100000, percent: 42, rejected: true });
  expect(eventUpdate(100, { utilization: .3 }, 100000)).toMatchObject({ percent: 30, resetsAt: null, severity: 'normal' });
});
it.each([{ rejected: true }, { severity: 'rejected' }, { status: 'rejected' }])('事件顶层及子窗口识别 %j', state => {
  for (const info of [state, { ...state, unifiedWindows: { five_hour: { resetsAt: 100 } } }]) {
    expect(eventUpdate(100, info, 2, false)).toMatchObject({ percent: 42, rejected: true });
  }
});

it('同周期缺状态保留拒绝，恢复和跨周期清除，子窗口继承顶层拒绝', () => {
  const prev = parseUsage({ rate_limits: { limits: [{ kind: 'session', percent: 42, status: 'rejected', resets_at: 100 }] } }, 1);
  const update = (info: object) => mergeClaudeEvent(prev, { type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', ...info } }, 2)?.limits[0];
  expect(update({ resetsAt: 100 })).toMatchObject({ rejected: true, percent: 42, severity: 'critical' });
  expect(update({ utilization: 0.5 })).toMatchObject({ rejected: true, percent: 50 });
  expect(update({ status: 'allowed' })).toMatchObject({ percent: 42, severity: 'normal' });
  expect(update({ resetsAt: 200 })?.rejected).toBeFalsy();
  expect(update({ resetsAt: 200 })?.percent).toBeNull();
  expect(update({ status: 'rejected', unifiedWindows: { five_hour: { resetsAt: 200 } } })).toMatchObject({ rejected: true });
});
