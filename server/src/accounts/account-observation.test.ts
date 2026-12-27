import { describe, expect, it } from 'vitest';
import {
  mergeObservation, observationView, OBSERVATION_TTL_MS,
  type AccountObservation, type ObservationSample,
} from './account-observation.js';

const failed = 'SECRET_MARKER';
const url = 'https://example.test/authorize?code=' + failed;
const extra = { error: { message: failed, raw: { url } }, warning: failed, path: 'C:\\tmp\\auth.json', token: failed };
const test = { ok: false, model: 'gpt-5', ms: 12, at: 9, ...extra };
const probe = {
  enabled: true, state: 'warn', window: 'weekly', nextAt: 25, checks: 1,
  lastTest: test, lastRun: { at: 7, ok: false, window: '5h', resetsAt: 33, ...extra }, ...extra,
} as const;
const window = { usedPercent: 95, windowMins: 300, resetsAt: 20, ...extra };
const codex = {
  fetchedAt: 8, planType: 'plus', ...extra,
  groups: [{ limitId: 'codex', limitName: 'Codex', primary: window, secondary: { ...window, resetsAt: 60 }, ...extra }],
};
const usage = {
  kind: 'claude' as const, info: {
    at: 8,
    limits: [{
      kind: 'weekly' as const, percent: 20, severity: 'normal' as const, resetsAt: 20,
      allowance: 40, shares: [{ model: 'Fable', percent: 10, ...extra }], ...extra,
    }], ...extra,
  }, ...extra,
};
const kiro = { kind: 'kiro' as const, info: { subscription: 'Pro', used: 1.5, limit: 50, resetsAt: 20, ...extra } };
const agy = {
  at: 8, groups: [{ name: 'Claude · GPT', buckets: [
    { window: '5h', percent: 100, resetsAt: 20, severity: 'critical' as const, ...extra },
    { window: 'weekly', percent: 80, resetsAt: 60, severity: 'warning' as const },
  ], ...extra }], ...extra,
};
const wallet = { currency: 'CNY', total: 0, granted: 0, toppedUp: null, ...extra };
const dsh = { wallets: [wallet], available: false, fetchedAt: 8, ...extra };
const observed = [{ model: 'hy4-flash', percent: 30, resetAt: 20, at: 8, ...extra }];
const credits = {
  at: 12, credits: 10, total: 30, used: 20, today: -1, yesterday: 2, planName: 'Pro',
  groups: [{ kind: 'bonus', name: '奖励', total: 30, used: 20, remain: 10,
    resetsAt: 40, expiresAt: 50, expiringCredits: 5, ...extra }], ...extra,
};

function clean(value: AccountObservation) {
  expect(JSON.stringify(value)).not.toMatch(/SECRET_MARKER|https?:|error|warning":|path|token|raw|message|authorize/);
}

describe('账号观测', () => {
  it('默认未知，Pi 不支持额度，非 CodeBuddy 不接收积分', () => {
    const empty = observationView('codex', undefined, 1);
    expect(empty.login).toEqual({ status: 'unknown', lastLoginAt: null, checkedAt: null, expiresAt: null });
    expect(empty.quota).toEqual({ status: 'unknown', checkedAt: null, fetchedAt: null, value: null });
    expect(mergeObservation('codex', empty, { at: 20, credits })).toBe(empty);
    expect(mergeObservation('pi', undefined, { at: 10, quota: usage, quotaFailed: true }).quota)
      .toEqual({ status: 'unavailable', checkedAt: null, fetchedAt: null, value: null });
    expect(observationView('codebuddy', undefined, 0).credits).toEqual(empty.quota);
  });

  it('检查不推断登录时间，令牌过期也不推断退出', () => {
    const a = mergeObservation('codex', undefined, { at: 10, login: { status: 'loggedIn', expiresAt: 11, ...extra } });
    expect(observationView('codex', a, 100).login)
      .toEqual({ status: 'loggedIn', checkedAt: 10, lastLoginAt: null, expiresAt: 11 });
    const b = mergeObservation('codex', a, { at: 12, login: { status: 'loggedIn', lastLoginAt: 11 } });
    const c = mergeObservation('codex', b, { at: 13, login: { status: 'invalid', expiresAt: null } });
    expect(c.login).toEqual({ status: 'invalid', checkedAt: 13, lastLoginAt: 11, expiresAt: null });
    expect(mergeObservation('codex', c, { at: 13, login: { status: 'loggedOut' } })).toBe(c);
    clean(a);
  });

  it('资料分字段排序，空样本、重复、迟到和非法时间保持引用', () => {
    const sample = { at: 20, plan: 'Plus', email: 'demo@example.test', authMode: 'chatgpt', planType: 'plus' };
    const a = mergeObservation('codex', undefined, sample);
    expect(a).toMatchObject({ email: sample.email, plan: 'Plus', authMode: 'chatgpt', planType: 'plus' });
    for (const s of [sample, { at: 30 }, { at: 19, plan: 'Pro' }, { at: NaN, name: 'A' }, { at: -1, plan: null }]) {
      expect(mergeObservation('codex', a, s)).toBe(a);
    }
    expect(mergeObservation('codex', a, { at: 21, plan: 'Plus' })).toBe(a);
    const b = mergeObservation('codex', a, { at: 10, name: '示例', plan: null });
    expect(b).toMatchObject({ name: '示例', plan: 'Plus' });
    expect(a.profileAt?.name).toBeUndefined();
    expect(mergeObservation('codex', b, { at: 21, plan: null }).plan).toBeNull();
    expect(mergeObservation('dsh', undefined, { at: 1, origin: 'https://EXAMPLE.test:8443/', authMode: 'account' }))
      .toMatchObject({ origin: 'https://example.test:8443', authMode: 'account' });
  });

  it('测试与探测只保留摘要，测试按自己的时间排序', () => {
    const a = mergeObservation('claude', undefined, { at: 10, lastTest: test, resetProbe: probe, ...extra });
    expect(a.lastTest).toEqual({ ok: false, model: 'gpt-5', ms: 12, at: 9 });
    expect(a.resetProbe).toEqual({
      enabled: true, state: 'warn', window: 'weekly', nextAt: 25, checks: 1,
      lastTest: a.lastTest, lastRun: { at: 7, ok: false, window: '5h', resetsAt: 33 },
    });
    expect(mergeObservation('claude', a, { at: 11, lastTest: { ...test, at: 8 } })).toBe(a);
    expect(mergeObservation('claude', a, { at: 10, resetProbe: { ...probe, enabled: false } })).toBe(a);
    clean(a);
  });

  it.each([
    ['claude', usage, 8], ['claude', kiro, 10], ['agy', agy, 8], ['codex', codex, 8],
    ['codebuddy', observed, 8], ['dsh', dsh, 8],
  ] as const)('%s 按协议投影，保留窗口和真实采集时间 %#', (family, quota, fetchedAt) => {
    const a = mergeObservation(family, undefined, { at: 10, quota });
    expect(a.quota).toMatchObject({ status: 'ok', checkedAt: 10, fetchedAt });
    expect(a.quota.value).toEqual(JSON.parse(JSON.stringify(quota, (key, v) => key in extra ? undefined : v)));
    expect(observationView(family, a, 19)).toBe(a);
    const reset = observationView(family, a, 20);
    expect(reset.quota.status).toBe(family === 'dsh' ? 'ok' : 'resetPending');
    expect(reset.quota.value).toBe(a.quota.value);
    expect(observationView(family, a, fetchedAt + OBSERVATION_TTL_MS).quota.status).toBe('expired');
    expect(a.quota.status).toBe('ok');
    clean(a);
  });

  it('失败保留有效值，同刻与迟到检查不回滚，旧缓存不能解除失败', () => {
    const a = mergeObservation('codex', undefined, { at: 10, quota: codex });
    const b = mergeObservation('codex', a, { at: 11, quotaFailed: true, quota: { ...codex, fetchedAt: 11 } });
    expect(b.quota).toMatchObject({ status: 'failed', checkedAt: 11, fetchedAt: 8 });
    expect(b.quota.value).toBe(a.quota.value);
    for (const at of [9, 11, 12]) expect(mergeObservation('codex', b, { at, quota: codex })).toBe(b);
    const c = mergeObservation('codex', b, { at: 13, quota: { ...codex, fetchedAt: 12 } });
    expect(c.quota).toMatchObject({ status: 'ok', fetchedAt: 12, checkedAt: 13 });
    expect(mergeObservation('codex', undefined, { at: 1, quotaFailed: true }).quota)
      .toEqual({ status: 'failed', value: null, checkedAt: 1, fetchedAt: null });
  });

  it('积分成功和失败均不推进被动额度时钟', () => {
    const a = mergeObservation('codebuddy', undefined, { at: 10, quota: observed, nickname: '小明' });
    const b = mergeObservation('codebuddy', a, { at: 15, credits });
    expect(b.quota).toBe(a.quota);
    expect(b.credits).toMatchObject({ status: 'ok', checkedAt: 15, fetchedAt: 12,
      value: { credits: 10, today: -1, groups: [{ expiringCredits: 5 }] } });
    expect(observationView('codebuddy', b, 20).credits?.status).toBe('ok');
    expect(observationView('codebuddy', b, 40).credits?.status).toBe('resetPending');
    expect(observationView('codebuddy', b, 50).credits?.status).toBe('expired');
    const c = mergeObservation('codebuddy', b, { at: 16, creditsFailed: true });
    expect(c.credits).toMatchObject({ status: 'failed', checkedAt: 16, fetchedAt: 12 });
    expect(c.credits?.value).toBe(b.credits?.value);
    const d = mergeObservation('codebuddy', c, { at: 18, quota: [{ ...observed[0], at: 17 }] });
    expect(d.quota).toMatchObject({ status: 'ok', checkedAt: 18, fetchedAt: 17 });
    expect(d.credits).toBe(c.credits);
    expect(mergeObservation('codebuddy', c, { at: 11, quotaFailed: true }).quota.status).toBe('failed');
    clean(b);
  });

  it('分批上报保留不同模型，单个模型的旧值不能回滚或续期', () => {
    const a = mergeObservation('codebuddy', undefined, { at: 10, quota: observed });
    const second = { model: 'other', percent: 15, at: 11, resetAt: 40 };
    const b = mergeObservation('codebuddy', a, { at: 12, quota: [second, { ...observed[0], at: 7, percent: 0 }] });
    expect(b.quota.fetchedAt).toBe(11);
    expect(b.quota.value).toEqual([{ model: 'hy4-flash', percent: 30, resetAt: 20, at: 8 }, second]);
    expect(mergeObservation('codebuddy', b, { at: 13, quota: observed })).toBe(b);
    expect(observationView('codebuddy', b, 20).quota.status).toBe('resetPending');
  });

  it('输入和旧值的额外属性不会随新样本扩散', () => {
    const previous = { ...observationView('agy', undefined, 10), ...extra };
    const a = mergeObservation('agy', previous, { at: 12, quota: agy, ...extra });
    clean(a);
    expect(a.quota.value).not.toBe(agy);
    expect(mergeObservation('agy', a, { at: 13, quota: { ...agy, at: 99 } }).quota.value).toBe(a.quota.value);
  });

  it('非本族、空、坏窗口与非法数组全部保留上次有效值', () => {
    const a = mergeObservation('codex', undefined, { at: 10, quota: codex });
    for (const quota of [null, agy, { groups: [], fetchedAt: 11 }, { groups: [null], fetchedAt: 11 },
      { ...codex, fetchedAt: NaN }, { ...codex, groups: Array(129).fill(codex.groups[0]) },
      { ...codex, groups: [{ ...codex.groups[0], primary: { ...window, usedPercent: 101 } }] },
    ]) {
      const b = mergeObservation('codex', a, { at: 11, quota } as ObservationSample);
      expect(b.quota.status).toBe('failed');
      expect(b.quota.value).toBe(a.quota.value);
    }
  });

  it('拒绝展示字段、枚举、模型和子窗口内的路径、授权链接与凭据', () => {
    const a = observationView('claude', undefined, 0);
    for (const bad of [url, extra.path, '/tmp/auth.json', '../private', 'Bearer abc', 'sk-123456',
      'ghp_abcdef', 'token=value', 'eyJabcdef.payload.sig', failed, extra, [failed]]) {
      const sample = { at: 10, email: bad, name: bad, plan: bad, authMode: bad, nickname: bad,
        origin: bad, planType: bad, login: { status: bad }, lastTest: { ...test, model: bad },
        resetProbe: { ...probe, state: bad }, ...extra } as unknown as ObservationSample;
      expect(mergeObservation('claude', a, sample)).toBe(a);
    }
    for (const field of [{ severity: failed }, { kind: url }, { shares: [{ model: url, percent: 2 }] }]) {
      const limits = [{ ...usage.info.limits[0], ...field }];
      const b = mergeObservation('claude', a, { at: 10, quota: { kind: 'claude', info: { at: 9, limits } } } as ObservationSample);
      expect(b.quota.status).toBe('failed');
      clean(b);
    }
  });
});
