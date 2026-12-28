import { expect, it } from 'vitest';
import { quotaFrom } from '../engine/adapters/claude/protocol.js';
import { parseQuota } from './agy-status.js';
import { parseCodexRateLimits } from './codex-status.js';
import { agy } from './sources/agy.js';
import { codex } from './sources/codex.js';
import { mergeClaudeEvent, parseUsage, quotaInfoToAgy, quotaInfoToUsage } from '../usage.js';
import { agyQuotaToUnified, claudeQuotaToUnified, codexQuotaToUnified, kiroQuotaToUnified } from './quota.js';
import { read } from './sources/validation.js';
import { claude } from './sources/claude.js';
import { suggestAccountByQuota } from './quotaAdvice.js';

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
