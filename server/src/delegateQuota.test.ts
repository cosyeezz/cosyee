// 委派路线的额度记忆：报错 / 事件 / 快照解析、失效、agy 模型族分池，以及路线选择据此跳过类型自己的路线。
import { describe, expect, it, vi } from 'vitest';
import { scheduler } from './scheduler/index.js';
import { DEFAULT_SUBAGENTS, type AgyQuota, type SubagentAvailability, type SubagentConfig } from '@cosyee/shared';
import type { DelegateBackend } from './delegate/backend.js';
import {
  agyModelPool,
  CLAUDE_LIMIT_RE,
  claudeModelFamily,
  formatResetIn,
  parseCnResetClock,
  parseHms,
  parseQuotaError,
  parseResetsClock,
  QUOTA_UNKNOWN_RESET_MS,
  QuotaMemory,
} from './delegate/quota.js';
import { classifyFailure } from './delegate/failure.js';
import { fallbackRoute, ownRouteAvailability, resolveRoute, routeAvailability, routeFallbacks } from './delegate/routes.js';

const H = 3_600_000;
const M = 60_000;
const T0 = Date.UTC(2026, 10, 29, 12, 0, 0); // 2026-11-29 12:00:00Z

function clock(start = T0) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('quota 解析', () => {
  it('parseHms / formatResetIn', () => {
    expect(parseHms('3h36m4s')).toBe((3 * 3600 + 36 * 60 + 4) * 1000);
    expect(parseHms('12m 5s')).toBe((12 * 60 + 5) * 1000);
    expect(parseHms('abc')).toBeNull();
    expect(parseHms('')).toBeNull();
    expect(formatResetIn(30_000)).toBe('1m');
    expect(formatResetIn(12 * M)).toBe('12m');
    expect(formatResetIn(4 * H + 32 * M)).toBe('4h32m');
    expect(formatResetIn(5 * H)).toBe('5h');
    expect(formatResetIn(51 * H)).toBe('2d3h');
  });

  it('agy 模型族：gemini 开头 → gemini，其它 → third-party，没有模型 → null', () => {
    expect(agyModelPool('gemini-3-pro')).toBe('gemini');
    expect(agyModelPool('Gemini-2.5-Flash')).toBe('gemini');
    expect(agyModelPool('claude-sonnet-4-5')).toBe('third-party');
    expect(agyModelPool('gpt-oss-120b')).toBe('third-party');
    expect(agyModelPool(null)).toBeNull();
    expect(agyModelPool('  ')).toBeNull();
  });

  it('Claude 模型族', () => {
    expect(claudeModelFamily('opus')).toBe('opus');
    expect(claudeModelFamily('claude-opus-4-5-20251101')).toBe('opus');
    expect(claudeModelFamily('claude-sonnet-4.5')).toBe('sonnet');
    expect(claudeModelFamily('opus[1m]')).toBe('opus');
    expect(claudeModelFamily('glm-5')).toBeNull();
    expect(claudeModelFamily(null)).toBeNull();
  });

  it('parseResetsClock：带时区的「resets 4:40am」取之后最近的那个时刻', () => {
    // 12:00Z = 04:00 America/Los_Angeles（11 月是 PST，UTC-8）→ 4:40am 还有 40 分钟
    expect(parseResetsClock("You've hit your 5-hour limit · resets 4:40am (America/Los_Angeles)", T0)).toBe(T0 + 40 * M);
    // 12:00Z = 20:00 Asia/Shanghai → 5pm 是明天 → 21h 后
    expect(parseResetsClock('resets 5pm (Asia/Shanghai)', T0)).toBe(T0 + 21 * H);
    // 指定日期
    expect(parseResetsClock('resets Dec 1, 9am (UTC)', T0)).toBe(Date.UTC(2026, 11, 1, 9, 0));
    // 光一个数字不可信
    expect(parseResetsClock('resets 5', T0)).toBeNull();
    expect(parseResetsClock('no reset here', T0)).toBeNull();
  });

  it('parseResetsClock：时区缩写与 UTC±n；认不出的时区返回 null，不按本机时区算', () => {
    // T0 = 12:00Z = 04:00 PST = 07:00 EST = 20:00 UTC+8
    for (const z of ['(PT)', '(PST)', '(PDT)', 'PT', 'PST']) {
      expect(parseResetsClock(`resets 4:40am ${z}`, T0), z).toBe(T0 + 40 * M);
    }
    expect(parseResetsClock('resets 8am (ET)', T0)).toBe(T0 + H);
    expect(parseResetsClock('resets 9pm (UTC+8)', T0)).toBe(T0 + H);
    expect(parseResetsClock('resets 9pm (GMT+08:00)', T0)).toBe(T0 + H);
    expect(parseResetsClock('resets 6:30pm (UTC+5:30)', T0)).toBe(T0 + H);
    expect(parseResetsClock('try again at 5:12 PM PT.', T0)).toBe(T0 + 13 * H + 12 * M);
    expect(parseResetsClock('resets 13:00 UTC', T0)).toBe(T0 + H);
    for (const z of ['(CST)', '(XYZ)', '(Mars/Olympus)', '(local time)', 'IST', '(UTC+99)']) {
      expect(parseResetsClock(`resets 4:40am ${z}`, T0), z).toBeNull();
    }
    // 认不出时区 → 额度记录按「重置时间未知」处理（15 分钟失效）
    expect(parseQuotaError('claude', "You've hit your 5-hour limit · resets 4:40am (CST)", null, T0)).toEqual({ pool: '*', resetsAt: null });
  });

  it('parseResetsClock：夏令时切换前后按目标时刻的偏移算', () => {
    // 2027-03-14 02:00 美西跳到 03:00：此刻 3 月 13 日 12:00 PST（20:00Z），次日 12:00 是 PDT（19:00Z）→ 23 小时
    const spring = Date.UTC(2027, 2, 13, 20, 0);
    expect(parseResetsClock('resets 12pm (PT)', spring)).toBe(Date.UTC(2027, 2, 14, 19, 0));
    expect(parseResetsClock('resets Mar 14, 3am (America/Los_Angeles)', spring)).toBe(Date.UTC(2027, 2, 14, 10, 0));
    // 2026-11-01 回拨：此刻 10 月 31 日 13:00 PDT（20:00Z），次日 13:00 是 PST（21:00Z）→ 25 小时
    expect(parseResetsClock('resets 1pm (PT)', Date.UTC(2026, 9, 31, 20, 0))).toBe(Date.UTC(2026, 10, 1, 21, 0));
    // 回拨日 1:30 出现两次：取现在之后最近的那个
    expect(parseResetsClock('resets 1:30am (PT)', Date.UTC(2026, 10, 1, 8, 10))).toBe(Date.UTC(2026, 10, 1, 8, 30));
    expect(parseResetsClock('resets 1:30am (PT)', Date.UTC(2026, 10, 1, 8, 40))).toBe(Date.UTC(2026, 10, 1, 9, 30));
  });

  it('CLAUDE_LIMIT_RE 导出可用', () => {
    expect(CLAUDE_LIMIT_RE.test("You've hit your 5-hour limit")).toBe(true);
    expect(CLAUDE_LIMIT_RE.test('429 rate limit')).toBe(false);
  });

  it('Claude：5 小时额度 / epoch 写法 / Opus 每周额度；普通 rate limit 与 Kiro 被拒不算', () => {
    expect(parseQuotaError('claude', "Claude AI usage limit reached|1796000000", null, T0)).toEqual({ pool: '*', resetsAt: 1796000000 * 1000 });
    expect(parseQuotaError('claude', "You've hit your 5-hour limit · resets 4:40am (America/Los_Angeles)", 'opus', T0)).toEqual({ pool: '*', resetsAt: T0 + 40 * M });
    expect(parseQuotaError('claude', "You've hit your Opus weekly limit · resets Dec 1, 9am (UTC)", 'opus', T0)).toEqual({
      pool: 'opus',
      resetsAt: Date.UTC(2026, 11, 1, 9, 0),
    });
    expect(parseQuotaError('claude', 'API Error: 429 rate limit, please slow down', null, T0)).toBeNull();
    expect(parseQuotaError('claude', 'Kiro 账号的请求被 kiro.rs 拒绝（401）：可能是登录已失效、额度已用完，或凭据被禁用', null, T0)).toBeNull();
    expect(parseQuotaError('claude', '', null, T0)).toBeNull();
  });

  it('agy：第三方池与账号自己的额度（按所用模型归池），重置时间来自中文提示或原文', () => {
    expect(parseQuotaError('agy', 'Antigravity 账号 a 的 Claude 等第三方模型额度已用完，约 4h32m15s 后重置：请改用 Gemini 模型', 'claude-sonnet-4-5', T0)).toEqual({
      pool: 'third-party',
      resetsAt: T0 + (4 * 3600 + 32 * 60 + 15) * 1000,
    });
    expect(parseQuotaError('agy', '⚠ Third-party quota reached. Please switch to Gemini models. Resets in 2h.', 'gpt-oss-120b', T0)).toEqual({
      pool: 'third-party',
      resetsAt: T0 + 2 * H,
    });
    expect(parseQuotaError('agy', '⚠ Individual quota reached. Resets in 3h36m4s.', 'gemini-3-pro', T0)).toEqual({
      pool: 'gemini',
      resetsAt: T0 + (3 * 3600 + 36 * 60 + 4) * 1000,
    });
    // Individual quota 用的是第三方模型 → 记第三方池；没指定模型 → gemini
    expect(parseQuotaError('agy', 'Antigravity 额度已用完：请换一个账号或稍后再试', 'claude-opus-4-5', T0)).toEqual({ pool: 'third-party', resetsAt: null });
    expect(parseQuotaError('agy', 'Antigravity 额度已用完：请换一个账号或稍后再试', null, T0)).toEqual({ pool: 'gemini', resetsAt: null });
    expect(parseQuotaError('agy', 'agy 未登录', null, T0)).toBeNull();
  });

  it('其它后端：只认明确的额度用完字样，按整个账号记', () => {
    expect(parseQuotaError('codex', 'Codex 额度已用完：You have hit your usage limit. Try again in 2 days 3 hours.', null, T0)).toEqual({
      pool: '*',
      resetsAt: T0 + 51 * H,
    });
    expect(parseQuotaError('codebuddy', 'Error: insufficient_quota', null, T0)).toEqual({ pool: '*', resetsAt: null });
    expect(parseQuotaError('kirocli', 'Monthly request limit: you have reached the monthly request limit', null, T0)).toEqual({ pool: '*', resetsAt: null });
    expect(parseQuotaError('dsh', 'network error: ECONNRESET', null, T0)).toBeNull();
    expect(parseQuotaError('pi', 'rate limited, retry later', null, T0)).toBeNull();
  });
});

describe('QuotaMemory', () => {
  it('有重置时间 → 到点失效；没有 → 15 分钟失效；已过的重置时间当作不知道', () => {
    const c = clock();
    const q = new QuotaMemory({ now: c.now });
    q.record({ backend: 'codex', accountId: 'a', resetsAt: T0 + 2 * H });
    q.record({ backend: 'codex', accountId: 'b' });
    const past = q.record({ backend: 'codex', accountId: 'c', resetsAt: T0 - 1 });
    expect(past.resetsAt).toBeNull();
    expect(past.expiresAt).toBe(T0 + QUOTA_UNKNOWN_RESET_MS);
    expect(q.check({ backend: 'codex', accountId: 'a' })?.reason).toBe('额度已用完，约 2h 后重置');
    expect(q.check({ backend: 'codex', accountId: 'b' })?.reason).toBe('额度已用完，重置时间未知，稍后再试');
    expect(q.check({ backend: 'codex', accountId: 'z' })).toBeNull();
    c.advance(15 * M);
    expect(q.check({ backend: 'codex', accountId: 'b' })).toBeNull();
    expect(q.check({ backend: 'codex', accountId: 'c' })).toBeNull();
    expect(q.check({ backend: 'codex', accountId: 'a' })?.reason).toBe('额度已用完，约 1h45m 后重置');
    c.advance(105 * M);
    expect(q.check({ backend: 'codex', accountId: 'a' })).toBeNull();
    expect(q.list()).toEqual([]);
  });

  it('agy 两个池互不影响；没指定模型的路线要两池都用完才挡', () => {
    const c = clock();
    const q = new QuotaMemory({ now: c.now });
    q.noteFailure('agy', 'acc', 'claude-sonnet-4-5', '⚠ Third-party quota reached. Resets in 4h32m.');
    expect(q.check({ backend: 'agy', accountId: 'acc', model: 'claude-opus-4-5' })?.reason).toBe('Claude 等第三方模型额度已用完，约 4h32m 后重置');
    expect(q.check({ backend: 'agy', accountId: 'acc', model: 'gemini-3-pro' })).toBeNull();
    expect(q.check({ backend: 'agy', accountId: 'acc', model: null })).toBeNull();
    q.noteFailure('agy', 'acc', 'gemini-3-pro', '⚠ Individual quota reached. Resets in 1h.');
    expect(q.check({ backend: 'agy', accountId: 'acc', model: 'gemini-3-pro' })?.reason).toBe('Gemini 模型额度已用完，约 1h 后重置');
    // 两池都用完：没指定模型的路线也挡，报最晚重置的那个
    expect(q.check({ backend: 'agy', accountId: 'acc', model: null })?.reason).toBe('Claude 等第三方模型额度已用完，约 4h32m 后重置');
    // Gemini 跑成功一次 → 只清 Gemini 池
    q.noteSuccess('agy', 'acc', 'gemini-3-pro');
    expect(q.check({ backend: 'agy', accountId: 'acc', model: 'gemini-3-pro' })).toBeNull();
    expect(q.check({ backend: 'agy', accountId: 'acc', model: 'claude-opus-4-5' })).not.toBeNull();
  });

  it('agy 额度快照：某组 100% 且没到重置 → 记该池；新鲜快照说没用完 → 清掉更早的记录', () => {
    const c = clock();
    const q = new QuotaMemory({ now: c.now });
    const snap = (geminiPct: number, thirdPct: number, at = c.now()): AgyQuota => ({
      at,
      groups: [
        { name: 'Gemini', buckets: [{ window: '5h', percent: geminiPct, severity: 'normal', resetsAt: T0 + 3 * H }] },
        {
          name: 'Claude · GPT',
          buckets: [
            { window: '5h', percent: thirdPct, severity: 'normal', resetsAt: T0 + 2 * H },
            { window: '7d', percent: thirdPct, severity: 'normal', resetsAt: T0 + 30 * H },
          ],
        },
      ],
    } as AgyQuota);
    q.noteAgyQuota('acc', snap(40, 100));
    expect(q.check({ backend: 'agy', accountId: 'acc', model: 'claude-sonnet-4-5' })?.reason).toBe('Claude 等第三方模型额度已用完，约 1d6h 后重置');
    expect(q.check({ backend: 'agy', accountId: 'acc', model: 'gemini-3-pro' })).toBeNull();
    // 报错记下的 Gemini 池，被之后新鲜的「Gemini 没用完」快照清掉
    q.noteFailure('agy', 'acc', 'gemini-3-pro', 'Antigravity 额度已用完');
    expect(q.check({ backend: 'agy', accountId: 'acc', model: 'gemini-3-pro' })).not.toBeNull();
    c.advance(1000);
    q.noteAgyQuota('acc', snap(40, 40));
    expect(q.check({ backend: 'agy', accountId: 'acc', model: 'gemini-3-pro' })).toBeNull();
    expect(q.check({ backend: 'agy', accountId: 'acc', model: 'claude-sonnet-4-5' })).toBeNull();
    // 旧快照（1 分钟以前采集的）不清
    q.noteFailure('agy', 'acc', 'gemini-3-pro', 'Antigravity 额度已用完');
    q.noteAgyQuota('acc', snap(40, 40, c.now() - 5 * M));
    expect(q.check({ backend: 'agy', accountId: 'acc', model: 'gemini-3-pro' })).not.toBeNull();
  });

  it('Claude rate_limit_event：rejected 记整个账号 / 按模型的每周额度；allowed 清整个账号；非订阅账号不记', () => {
    const c = clock();
    const q = new QuotaMemory({ now: c.now });
    const ev = (status: string, type: string, resetsAt = (T0 + 4 * H + 32 * M) / 1000) => ({
      type: 'rate_limit_event',
      rate_limit_info: { status, rateLimitType: type, resetsAt },
    });
    expect(q.noteClaudeRateLimitEvent(ev('rejected', 'five_hour'), 'api1', 'api')).toBeNull();
    expect(q.check({ backend: 'claude', accountId: 'api1', model: 'opus' })).toBeNull();

    q.noteClaudeRateLimitEvent(ev('rejected', 'five_hour'), 'sub', 'subscription');
    expect(q.check({ backend: 'claude', accountId: 'sub', model: 'sonnet' })?.reason).toBe('额度已用完，约 4h32m 后重置');
    q.noteClaudeRateLimitEvent(ev('allowed', 'five_hour'), 'sub', 'subscription');
    expect(q.check({ backend: 'claude', accountId: 'sub', model: 'sonnet' })).toBeNull();

    q.noteClaudeRateLimitEvent(ev('rejected', 'seven_day_opus', (T0 + 50 * H) / 1000), 'sub', 'subscription');
    expect(q.check({ backend: 'claude', accountId: 'sub', model: 'claude-opus-4-5' })?.reason).toBe('Opus 每周额度已用完，约 2d2h 后重置');
    expect(q.check({ backend: 'claude', accountId: 'sub', model: 'sonnet' })).toBeNull();
    expect(q.check({ backend: 'claude', accountId: 'sub', model: null })).toBeNull();
    // allowed_warning 不清按模型的每周额度
    q.noteClaudeRateLimitEvent(ev('allowed_warning', 'five_hour'), 'sub', 'subscription');
    expect(q.check({ backend: 'claude', accountId: 'sub', model: 'opus' })).not.toBeNull();
    // 不认识的事件忽略
    expect(q.noteClaudeRateLimitEvent({ type: 'other' }, 'sub', 'subscription')).toBeNull();
  });

  it('Kiro 凭据 quota → Claude 的 Kiro 账号与 Kiro CLI 都挡（带查到的重置时间）；凭据恢复 ok 清掉', () => {
    const c = clock();
    const q = new QuotaMemory({ now: c.now });
    q.noteKiroBalance('k1', T0 + 3 * 24 * H);
    q.noteKiroCredential('k1', 'quota');
    expect(q.check({ backend: 'claude', accountId: 'k1', model: 'claude-sonnet-4.5' })?.reason).toBe('额度已用完，约 3d 后重置');
    expect(q.check({ backend: 'kirocli', accountId: 'k1', model: null })?.reason).toBe('额度已用完，约 3d 后重置');
    q.noteKiroCredential('k1', 'expired');
    expect(q.check({ backend: 'kirocli', accountId: 'k1' })).not.toBeNull();
    q.noteKiroCredential('k1', 'ok');
    expect(q.check({ backend: 'claude', accountId: 'k1' })).toBeNull();
    expect(q.check({ backend: 'kirocli', accountId: 'k1' })).toBeNull();
    // 没查到重置时间 → 15 分钟
    q.noteKiroCredential('k2', 'quota');
    expect(q.check({ backend: 'kirocli', accountId: 'k2' })?.resetsAt).toBeNull();
    c.advance(QUOTA_UNKNOWN_RESET_MS);
    expect(q.check({ backend: 'kirocli', accountId: 'k2' })).toBeNull();
  });

  it('Kiro 账号被 kiro.rs 拒绝（原因说不准）→ 不记，只请 KiroManager 重读凭据状态', () => {
    const q = new QuotaMemory({ now: () => T0 });
    const calls: string[] = [];
    const fn = (id: string) => calls.push(id);
    q.setKiroRefresher(fn);
    expect(q.noteFailure('claude', 'k1', null, 'Kiro 账号的请求被 kiro.rs 拒绝（401）：可能是登录已失效、额度已用完')).toBeNull();
    expect(calls).toEqual(['k1']);
    expect(q.check({ backend: 'claude', accountId: 'k1' })).toBeNull();
    q.unsetKiroRefresher(() => {});
    q.noteFailure('claude', 'k1', null, '被 kiro.rs 拒绝');
    expect(calls).toHaveLength(2);
    q.unsetKiroRefresher(fn);
    q.noteFailure('claude', 'k1', null, '被 kiro.rs 拒绝');
    expect(calls).toHaveLength(2);
  });

  it('Claude unifiedWindows：逐窗口记 / 清；顶层 allowed 不清被拒的按模型额度', () => {
    const q = new QuotaMemory({ now: () => T0 });
    const win = (status: string, at = T0 + 4 * H) => ({ status, utilization: status === 'rejected' ? 1 : 0.2, resetsAt: at / 1000 });
    const send = (info: Record<string, unknown>) => q.noteClaudeRateLimitEvent({ type: 'rate_limit_event', rate_limit_info: info }, 'sub', 'subscription');
    const blocked = (model: string | null) => q.check({ backend: 'claude', accountId: 'sub', model });

    // 顶层 allowed，但 Opus 每周窗口被拒 → 只挡 Opus
    send({
      status: 'allowed',
      rateLimitType: 'five_hour',
      resetsAt: (T0 + 4 * H) / 1000,
      unifiedWindows: { five_hour: win('allowed'), seven_day: win('allowed'), seven_day_opus: win('rejected', T0 + 48 * H), seven_day_oauth_apps: win('rejected') },
    });
    expect(blocked('opus')?.reason).toBe('Opus 每周额度已用完，约 2d 后重置');
    expect(blocked('sonnet')).toBeNull();
    expect(blocked(null)).toBeNull();

    // 只有 unifiedWindows 的事件：总额度被拒挡整个账号（取最晚的重置时间）；没提到 Opus 的不动
    send({ unifiedWindows: { five_hour: win('rejected', T0 + H), seven_day: win('rejected', T0 + 30 * H) } });
    expect(blocked('sonnet')?.resetsAt).toBe(T0 + 30 * H);
    expect(blocked('opus')).not.toBeNull();

    // 顶层 allowed 但每周窗口仍被拒 → 整个账号不清
    send({ status: 'allowed', rateLimitType: 'five_hour', unifiedWindows: { five_hour: win('allowed'), seven_day: win('rejected', T0 + 30 * H) } });
    expect(blocked('sonnet')?.resetsAt).toBe(T0 + 30 * H);

    // 全部可用 → 整个账号清掉；Opus 窗口没出现，保留
    send({ unifiedWindows: { five_hour: win('allowed'), seven_day: win('allowed_warning') } });
    expect(blocked('sonnet')).toBeNull();
    expect(blocked('opus')).not.toBeNull();
    send({ unifiedWindows: { seven_day_opus: win('allowed') } });
    expect(blocked('opus')).toBeNull();

    // 正在用超额计费：窗口标 rejected 也放行
    expect(send({ status: 'allowed', rateLimitType: 'five_hour', isUsingOverage: true, unifiedWindows: { five_hour: win('rejected') } })).toBeNull();
    expect(blocked('sonnet')).toBeNull();
  });

  it('noteSuccess：同池的快照记录也清掉；Kiro 两个后端共用凭据，另一边的快照记录一起清', () => {
    const q = new QuotaMemory({ now: () => T0 });
    q.noteKiroCredential('k1', 'quota');
    q.record({ backend: 'claude', accountId: 'k1', pool: 'opus', source: 'error' });
    q.noteSuccess('kirocli', 'k1', null);
    expect(q.check({ backend: 'kirocli', accountId: 'k1' })).toBeNull();
    expect(q.check({ backend: 'claude', accountId: 'k1' })).toBeNull();
    // 另一边按模型 / 报错记的不动
    expect(q.check({ backend: 'claude', accountId: 'k1', model: 'opus' })).not.toBeNull();
  });

  it('noteSuccess：agy 快照记的池清掉，成功之前采集的缓存快照不会再记回来', () => {
    const c = clock();
    const q = new QuotaMemory({ now: c.now });
    const full = (at: number): AgyQuota =>
      ({
        at,
        groups: [
          { name: 'Gemini', buckets: [{ window: '5h', percent: 100, severity: 'critical', resetsAt: T0 + 3 * H }] },
          { name: 'Claude · GPT', buckets: [{ window: '5h', percent: 100, severity: 'critical', resetsAt: T0 + 3 * H }] },
        ],
      }) as AgyQuota;
    const cached = full(c.now());
    q.noteAgyQuota('acc', cached);
    c.advance(1000);
    q.noteSuccess('agy', 'acc', 'gemini-3-pro');
    const gemini = () => q.check({ backend: 'agy', accountId: 'acc', model: 'gemini-3-pro' });
    expect(gemini()).toBeNull();
    expect(q.check({ backend: 'agy', accountId: 'acc', model: 'claude-sonnet-4-5' })).not.toBeNull();
    q.noteAgyQuota('acc', cached);
    expect(gemini()).toBeNull();
    // 成功之后新采集的快照照常生效
    c.advance(1000);
    q.noteAgyQuota('acc', full(c.now()));
    expect(gemini()).not.toBeNull();
  });

  it('subscribe：有实质变化才通知并按间隔合并；重复记录不通知；到期自动通知；退订后不再回调', async () => {
    vi.useFakeTimers({ now: T0 });
    scheduler.startForTest();
    try {
      const q = new QuotaMemory();
      let n = 0;
      const off = q.subscribe(() => n++, 1000);
      q.record({ backend: 'codex', accountId: 'a', resetsAt: T0 + 60_000 });
      q.record({ backend: 'codex', accountId: 'b', resetsAt: T0 + 90_000 });
      expect(n).toBe(0);
      vi.advanceTimersByTime(1000);
      expect(n).toBe(1);
      q.record({ backend: 'codex', accountId: 'a', resetsAt: T0 + 60_000 });
      q.clear('codex', 'nobody');
      vi.advanceTimersByTime(2000);
      expect(n).toBe(1);
      q.noteSuccess('codex', 'b', null);
      vi.advanceTimersByTime(1000);
      expect(n).toBe(2);
      // a 到期：没人查询也会通知
      vi.advanceTimersByTime(60_000);
      expect(n).toBe(3);
      expect(q.list()).toEqual([]);
      off();
      q.record({ backend: 'codex', accountId: 'c' });
      vi.advanceTimersByTime(QUOTA_UNKNOWN_RESET_MS + 2000);
      expect(n).toBe(3);
    } finally {
      await scheduler.shutdown();
      vi.useRealTimers();
    }
  });

  it('accountState：整个账号 / 全部池用完为 exhausted；只有部分池给出范围', () => {
    const q = new QuotaMemory({ now: () => T0 });
    expect(q.accountState('agy', 'a')).toBeNull();
    q.record({ backend: 'agy', accountId: 'a', pool: 'third-party', resetsAt: T0 + 2 * H });
    expect(q.accountState('agy', 'a')).toEqual({ exhausted: false, resetsAt: T0 + 2 * H, scope: 'Claude 等第三方模型' });
    q.record({ backend: 'agy', accountId: 'a', pool: 'gemini', resetsAt: T0 + 5 * H });
    expect(q.accountState('agy', 'a')).toEqual({ exhausted: true, resetsAt: T0 + 5 * H, scope: '' });
    q.record({ backend: 'codex', accountId: 'x' });
    expect(q.accountState('codex', 'x')).toEqual({ exhausted: true, resetsAt: null, scope: '' });
  });
});

describe('routes.ts 额度不可用', () => {
  const backend = (id: string, avail: Record<string, SubagentAvailability> = {}): DelegateBackend => ({
    id,
    label: id,
    available: () => true,
    accountAvailability: (acc) => avail[acc] ?? { ok: true },
    models: async () => ({ models: [], current: null, at: 0 }),
    run: async () => ({ stopReason: 'end_turn', response: '', sessionId: '', accountId: '', toolCalls: 0 }),
  });
  const agy = backend('agy', { gone: { ok: false, reason: '账号已移除' } });
  const claude = backend('claude');
  const mk = () => {
    const q = new QuotaMemory({ now: () => T0 });
    const deps = {
      backendFor: (id: string) => (id === 'agy' ? agy : id === 'claude' ? claude : null),
      accountsForGroup: (g: string) => (g === 'agy' ? ['a'] : g === 'claude' ? ['b'] : g === 'kiro' ? ['gone'] : []),
      quota: (r: Parameters<QuotaMemory['check']>[0]) => q.check(r),
    };
    return { q, deps };
  };
  const cfg: SubagentConfig = {
    ...structuredClone(DEFAULT_SUBAGENTS),
    mode: 'delegate',
    delegate: {
      default: { backend: 'claude', group: 'claude', model: 'opus', effort: null },
      agents: {
        Explore: { backend: 'agy', group: 'agy', model: 'claude-sonnet-4-5', effort: null },
        Plan: { backend: 'agy', group: 'agy', model: 'gemini-3-pro', effort: null },
        'general-purpose': { backend: 'claude', group: 'kiro', model: 'sonnet', effort: null },
      },
    },
  };

  it('自己的路线所在额度池用完 → resolveRoute 走默认并带原因与原路线；别的池不受影响', () => {
    const { q, deps } = mk();
    q.record({ backend: 'agy', accountId: 'a', pool: 'third-party', resetsAt: T0 + 4 * H + 32 * M });
    expect(ownRouteAvailability(cfg.delegate.agents!.Explore, deps)).toEqual({ ok: false, reason: 'Claude 等第三方模型额度已用完，约 4h32m 后重置' });
    // routeAvailability 不看额度
    expect(routeAvailability(cfg.delegate.agents!.Explore, deps)).toEqual({ ok: true });
    expect(resolveRoute(cfg, 'Explore', deps)).toMatchObject({
      backend: claude,
      accountId: 'b',
      route: cfg.delegate.default,
      own: false,
      fallbackReason: 'Claude 等第三方模型额度已用完，约 4h32m 后重置',
      fallbackFrom: cfg.delegate.agents!.Explore,
    });
    expect(resolveRoute(cfg, 'Plan', deps)).toMatchObject({ backend: agy, accountId: 'a', own: true });
    expect(resolveRoute(cfg, 'Plan', deps)?.fallbackReason).toBeUndefined();
    const gDeps = { ...deps, accountsForGroup: (g: string) => (g === 'agy' ? ['a'] : g === 'claude' ? ['b'] : []) };
    expect(routeFallbacks(cfg, gDeps)).toEqual({
      Explore: 'Claude 等第三方模型额度已用完，约 4h32m 后重置',
      'general-purpose': 'Kiro 没有已登录账号',
    });
  });

  it('默认路线额度用完不影响委派可用性：照样走默认路线', () => {
    const { q, deps } = mk();
    q.record({ backend: 'claude', accountId: 'b', resetsAt: T0 + H });
    expect(resolveRoute(cfg, 'Statusline', deps)).toMatchObject({ backend: claude, accountId: 'b', own: false });
    expect(routeFallbacks(cfg, deps).Statusline).toBeUndefined();
  });

  it('fallbackRoute：自己的路线刚因额度失败（已记下）→ 仍回退到默认路线；一开始就跳过的 → 同账号默认模型', () => {
    const { q, deps } = mk();
    q.record({ backend: 'agy', accountId: 'a', pool: 'third-party', resetsAt: T0 + H });
    expect(fallbackRoute(cfg, 'Explore', deps)).toMatchObject({ accountId: 'b', route: { backend: 'claude', group: 'claude', model: 'opus' }, accountDefault: false });
    expect(fallbackRoute(cfg, 'Explore', deps, { onDefault: true })).toMatchObject({ accountId: 'b', route: { backend: 'claude', group: 'claude', model: null }, accountDefault: true });
    // 自己的路线是账号不可用（不是额度）→ 照旧按默认路线算
    const gDeps = { ...deps, accountsForGroup: (g: string) => (g === 'agy' ? ['a'] : g === 'claude' ? ['b'] : []) };
    expect(fallbackRoute(cfg, 'general-purpose', gDeps)).toMatchObject({ route: { model: null }, accountDefault: true });
  });

  it('额度检查抛错 → 当作没有记录', () => {
    const deps = {
      backendFor: (id: string) => (id === 'agy' ? agy : claude),
      accountsForGroup: (g: string) => (g === 'agy' ? ['a'] : ['b']),
      quota: () => { throw new Error('boom'); },
    };
    expect(ownRouteAvailability(cfg.delegate.agents!.Explore, deps)).toEqual({ ok: true });
  });
});

describe('CodeBuddy 按模型限额（6004）与积分用尽（14018）', () => {
  const A = 'RequestError: Quota exceeded: 429 您的使用量已超出频率限制，将在 2026-12-05 00:23:11 UTC+8 重置，您也可以切换其他模型继续使用。';
  const B = 'RequestError: Quota exceeded: 429 额度已用尽，请访问以下链接，购买加量包以获取更多额度：https://www.codebuddy.cn/profile/usage';
  const reset = Date.UTC(2026, 11, 4, 16, 23, 11); // 2026-12-05 00:23:11 +08:00

  it('parseCnResetClock：时区 / 无秒 / 全角冒号变体', () => {
    expect(parseCnResetClock(A, T0)).toBe(reset);
    expect(parseCnResetClock('将在 2026-12-05 00:23:11 UTC+08:00 重置', T0)).toBe(reset);
    expect(parseCnResetClock('将在 2026-12-05 00：23 UTC+8 重置', T0)).toBe(reset - 11_000);
    expect(parseCnResetClock('将在 2026-12-04 20:00:00 UTC-4 重置', T0)).toBe(Date.UTC(2026, 11, 5, 0, 0, 0));
    expect(parseCnResetClock('将在 2026-11-01 00:00:00 UTC+8 重置', T0)).toBeNull(); // 已过
    expect(parseCnResetClock(B, T0)).toBeNull();
  });

  it('A 类：按模型分池，resetsAt 为真实时刻，标签带重置', () => {
    expect(parseQuotaError('codebuddy', A, 'deepseek-v4.1-flash', T0)).toEqual({ pool: 'deepseek-v4.1-flash', resetsAt: reset });
    const c = classifyFailure({ backend: 'codebuddy', message: A, model: 'deepseek-v4.1-flash', now: T0 });
    expect(c).toMatchObject({ kind: 'quota', pool: 'deepseek-v4.1-flash', resetsAt: reset });
    expect(c.label).toMatch(/^模型额度已用完（.+后重置）$/);
  });

  it('B 类：整个账号，无重置时刻，标签积分已用完', () => {
    expect(parseQuotaError('codebuddy', B, 'deepseek-v4.1-flash', T0)).toEqual({ pool: '*', resetsAt: null });
    expect(classifyFailure({ backend: 'codebuddy', message: B, model: 'deepseek-v4.1-flash', now: T0 })).toMatchObject({ kind: 'quota', pool: '*', label: '积分已用完' });
  });

  it('A 类只挡该账号的这个模型，同账号其它模型与其它账号不受影响', () => {
    const c = clock();
    const q = new QuotaMemory({ now: c.now });
    q.noteFailure('codebuddy', 'a', 'deepseek-v4.1-flash', A);
    expect(q.check({ backend: 'codebuddy', accountId: 'a', model: 'deepseek-v4.1-flash' })).toMatchObject({ pool: 'deepseek-v4.1-flash', resetsAt: reset });
    expect(q.check({ backend: 'codebuddy', accountId: 'a', model: 'hy4-flash' })).toBeNull();
    expect(q.check({ backend: 'codebuddy', accountId: 'a', model: null })).toBeNull();
    expect(q.check({ backend: 'codebuddy', accountId: 'b', model: 'deepseek-v4.1-flash' })).toBeNull();
    // 15 分钟后仍挡着（不再按 15 分钟兜底）
    c.advance(20 * M);
    expect(q.check({ backend: 'codebuddy', accountId: 'a', model: 'deepseek-v4.1-flash' })).not.toBeNull();
    // B 类挡整个账号
    q.noteFailure('codebuddy', 'b', 'hy4-flash', B);
    expect(q.check({ backend: 'codebuddy', accountId: 'b', model: 'anything' })).toMatchObject({ pool: '*' });
  });
});
