import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuotaInfo, UsageInfo } from '@cosyee/shared';
import { isolatedAccountsRoot } from './accounts/isolated.js';
import { fetchIsolatedClaudeQuota, fetchUsage, parseUsage, quotaInfoToUsage, UsageProvider, type VmQuotaBridge } from './usage.js';

const cpSpies = vi.hoisted(() => ({
  spawn: vi.fn(() => { throw new Error('单测禁止启动真实命令'); }),
}));

vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const reject = () => { throw new Error('单测禁止启动真实命令'); };
  const methods = { spawn: cpSpies.spawn, exec: reject, execFile: reject, spawnSync: reject, execSync: reject, execFileSync: reject, fork: reject };
  return { ...original, ...methods, default: { ...original, ...methods } };
});

beforeEach(() => {
  vi.stubGlobal('fetch', async () => { throw new Error('单测禁止外网'); });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('parseUsage', () => {
  it('解析 limits', () => {
    const u = parseUsage({
      rate_limits: {
        limits: [
          { kind: 'session', percent: 12.4, resets_at: 1800000000 },
          { kind: 'weekly_all', percent: 100, resets_at: 1800000000 },
          { kind: 'weekly_scoped', percent: 30, scope: { model: { display_name: 'Fable' } } },
        ],
        weekly_scoped_shares: [{ limit_index: 2, used_percent_of_weekly: 15, allowance_percent_of_weekly: 50 }],
      },
    }, 1);
    expect(u?.limits.map((l) => [l.kind, l.percent, l.severity])).toEqual([['session', 12, 'normal'], ['weekly', 100, 'critical'], ['scoped', 30, 'normal']]);
    expect(u?.limits[1].shares).toEqual([{ model: 'Fable', percent: 15 }]);
    expect(u?.limits[2].allowance).toBe(50);
    expect(u?.limits[0].resetsAt).toBe(1800000000000);
  });
  it('无额度信息 → null', () => {
    expect(parseUsage({})).toBeNull();
    expect(parseUsage({ rate_limits: {}, rate_limits_available: false })).toBeNull();
  });
});

function sample(percent: number, at: number): UsageInfo {
  return { at, limits: [{ kind: 'session', percent, severity: 'normal', resetsAt: null }] };
}

function event(percent: number) {
  return { type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', utilization: percent / 100 } };
}

function deferredUsage() {
  let resolve!: (value: UsageInfo | null) => void;
  const promise = new Promise<UsageInfo | null>(done => { resolve = done; });
  return { promise, resolve };
}

describe('UsageProvider', () => {
  it('单次失效清掉原额度与轮末间隔，旧响应和重复回调不影响恢复后的请求', async () => {
    const old = deferredUsage();
    const next = deferredUsage();
    const initial = sample(88, 100);
    const fresh = sample(94, 300);
    const fetchWithInvalidation = vi.fn<(invalidate: () => void) => Promise<UsageInfo | null>>()
      .mockResolvedValueOnce(initial).mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const provider = new UsageProvider({ fetchWithInvalidation }, () => 100);
    expect(await provider.get()).toBe(initial);
    const first = provider.get(true);
    const invalidate = fetchWithInvalidation.mock.calls[1][0];
    expect(provider.peek()).toBe(initial);
    invalidate();
    expect(provider.peek()).toBeNull();
    const second = provider.afterTurn();
    expect(fetchWithInvalidation).toHaveBeenCalledTimes(3);
    invalidate();
    old.resolve(sample(93, 200));
    expect(await first).toBeNull();
    expect(provider.peek()).toBeNull();
    const joined = provider.get(true);
    expect(fetchWithInvalidation).toHaveBeenCalledTimes(3);
    next.resolve(fresh);
    expect(await second).toBe(fresh);
    expect(await joined).toBe(fresh);
    invalidate();
    fetchWithInvalidation.mock.calls[2][0]();
    expect(provider.peek()).toBe(fresh);
    expect(await provider.afterTurn()).toBe(fresh);
    expect(fetchWithInvalidation).toHaveBeenCalledTimes(3);
  });

  it('后台刷新同步失效时立即拒绝旧缓存，不重新挂回旧 pending', async () => {
    let now = 100;
    const old = deferredUsage();
    const fresh = sample(94, 60_101);
    const fetchWithInvalidation = vi.fn<(invalidate: () => void) => Promise<UsageInfo | null>>()
      .mockImplementationOnce(invalidate => {
        invalidate();
        return old.promise;
      }).mockResolvedValueOnce(fresh);
    const provider = new UsageProvider({ fetchWithInvalidation }, () => now, () => 5);
    provider.mergeEvent(event(88));
    now += 60_000;
    const stale = provider.get();
    expect(fetchWithInvalidation).toHaveBeenCalledOnce();
    expect(provider.peek()).toBeNull();
    expect(await stale).toBeNull();
    const recovered = provider.get();
    expect(fetchWithInvalidation).toHaveBeenCalledTimes(2);
    expect(await recovered).toBe(fresh);
    old.resolve(null);
    await old.promise;
    expect(provider.peek()).toBe(fresh);
  });

  it.each(['空值', '同步异常', '异步拒绝'])('普通%s保留原额度和时间，结算后失效回调不能打断同代请求', async failure => {
    let now = 100;
    const initial = sample(88, now);
    const next = deferredUsage();
    const fetchWithInvalidation = vi.fn<(invalidate: () => void) => Promise<UsageInfo | null>>()
      .mockResolvedValueOnce(initial).mockImplementationOnce(() => {
        if (failure === '同步异常') throw new Error('模拟失败');
        return failure === '异步拒绝' ? Promise.reject(new Error('模拟失败')) : Promise.resolve(null);
      }).mockReturnValueOnce(next.promise);
    const provider = new UsageProvider({ fetchWithInvalidation }, () => now);
    expect(await provider.get()).toBe(initial);
    now += 100;
    expect(await provider.get(true)).toBe(initial);
    now += 29_999;
    expect(await provider.get()).toBe(initial);
    expect(fetchWithInvalidation).toHaveBeenCalledTimes(2);
    now++;
    expect(await provider.get()).toBe(initial);
    expect(fetchWithInvalidation).toHaveBeenCalledTimes(3);
    fetchWithInvalidation.mock.calls[0][0]();
    fetchWithInvalidation.mock.calls[1][0]();
    expect(provider.peek()).toBe(initial);
    const joined = provider.get(true);
    expect(fetchWithInvalidation).toHaveBeenCalledTimes(3);
    const fresh = sample(94, now);
    next.resolve(fresh);
    expect(await joined).toBe(fresh);
  });

  it('换代后迟到失效仅归属旧请求，不清新代或另一个同代实例的缓存', async () => {
    let generation = 3;
    const old = deferredUsage();
    const next = deferredUsage();
    const fetchWithInvalidation = vi.fn<(invalidate: () => void) => Promise<UsageInfo | null>>()
      .mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const provider = new UsageProvider({ fetchWithInvalidation }, () => 100, () => generation);
    const other = new UsageProvider({ fetchWithInvalidation }, () => 100, () => generation);
    const pending = provider.get();
    const invalidate = fetchWithInvalidation.mock.calls[0][0];
    generation++;
    other.mergeEvent(event(41));
    const nextPending = provider.get();
    invalidate();
    old.resolve(null);
    expect(await pending).toBeNull();
    const joined = provider.get();
    expect(fetchWithInvalidation).toHaveBeenCalledTimes(2);
    const fresh = sample(94, 200);
    next.resolve(fresh);
    expect(await nextPending).toBe(fresh);
    expect(await joined).toBe(fresh);
    invalidate();
    expect(provider.peek()).toBe(fresh);
    expect(other.peek()).toEqual(sample(41, 100));
  });

  it('普通函数始终零参同步发起，同步抛错沿用失败回退', async () => {
    const initial = sample(88, 100);
    const fetcher = vi.fn<() => Promise<UsageInfo | null>>()
      .mockResolvedValueOnce(initial).mockImplementationOnce(() => { throw new Error('模拟失败'); });
    const provider = new UsageProvider(fetcher, () => 100);
    const pending = provider.get();
    expect(fetcher.mock.calls).toEqual([[]]);
    expect(await pending).toBe(initial);
    expect(await provider.get(true)).toBe(initial);
    expect(fetcher.mock.calls).toEqual([[], []]);
    expect(provider.peek()).toBe(initial);
  });

  it.each([100, 150, null])('同代挂起的采集返回 %s 时保留较新或同刻事件，轮末仍可补采', async at => {
    let now = 90;
    const old = deferredUsage();
    const fresh = sample(42, 200);
    const fetcher = vi.fn(async (): Promise<UsageInfo | null> => fresh).mockImplementationOnce(() => old.promise);
    const provider = new UsageProvider(fetcher, () => now, () => 3);
    const pending = provider.get();
    provider.mergeEvent(event(61), 150);
    const live = provider.peek();
    expect(live).toEqual(sample(61, 150));
    now = 170;
    old.resolve(at === null ? null : sample(73, at));
    expect(await pending).toBe(live);
    expect(provider.peek()).toBe(live);
    // 160 晚于有效值 150，尽管早于尝试完成时间 170。
    provider.mergeEvent(event(62), 160);
    expect(provider.peek()).toEqual(sample(62, 160));
    expect(fetcher).toHaveBeenCalledOnce();
    now = 210;
    expect(await provider.afterTurn()).toBe(fresh);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('事件后主动拉取可接受同刻样本，并从此次成功开始计算轮末间隔', async () => {
    let now = 150;
    const fresh = sample(73, now);
    const fetcher = vi.fn(async () => fresh);
    const provider = new UsageProvider(fetcher, () => now, () => 3);
    provider.mergeEvent(event(61), now);
    expect(provider.peek()).toEqual(sample(61, now));
    expect(await provider.get(true)).toBe(fresh);
    expect(provider.peek()).toBe(fresh);
    provider.mergeEvent(event(42), now);
    now += 179_999;
    expect(await provider.afterTurn()).toBe(fresh);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('无校验回调时按真实采样时间接受晚于事件的响应，尝试时间从完成时计算', async () => {
    let now = 90;
    const pending = deferredUsage();
    const fetcher = vi.fn(() => pending.promise);
    const provider = new UsageProvider(fetcher, () => now);
    const result = provider.get(true);
    provider.mergeEvent(event(61), 150);
    const fresh = sample(73, 200);
    now = 300;
    pending.resolve(fresh);
    expect(await result).toBe(fresh);
    expect(provider.peek()).toBe(fresh);
    now += 59_999;
    expect(await provider.get()).toBe(fresh);
    expect(await provider.afterTurn(60_000)).toBe(fresh);
    expect(fetcher).toHaveBeenCalledOnce();
    now++;
    expect(await provider.get()).toBe(fresh);
    await provider.waitForRefresh();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([['rejected', 'critical'], ['allowed_warning', 'warning'], ['allowed', 'normal']])('事件状态 %s 在低百分比时记为 %s', (status, severity) => {
    const provider = new UsageProvider(async () => null, () => 170);
    provider.mergeEvent({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', utilization: 0.42, status } }, 160);
    expect(provider.peek()?.limits).toEqual([{ kind: 'session', percent: 42, severity, ...(status === 'rejected' && { rejected: true }), resetsAt: null }]);
  });

  it('同刻或更早的多窗口事件不能覆盖先到样本，较新事件合并并保留模型明细', async () => {
    const original: UsageInfo = { at: 150, limits: [
      ...sample(41, 150).limits,
      { kind: 'weekly', percent: 20, severity: 'normal', resetsAt: null, shares: [{ model: 'Mock', percent: 15 }] },
      { kind: 'scoped', percent: 30, severity: 'normal', resetsAt: null, model: 'Mock', allowance: 50 },
    ] };
    const provider = new UsageProvider(async () => original, () => 170);
    expect(await provider.get()).toBe(original);
    const update = { type: 'rate_limit_event', rate_limit_info: {
      unifiedWindows: { five_hour: { utilization: 0.61 }, seven_day: { utilization: 0.45 } },
    } };
    for (const at of [100, 150]) {
      provider.mergeEvent(update, at);
      expect(provider.peek()).toBe(original);
    }
    provider.mergeEvent(update, 160);
    expect(provider.peek()).toEqual({ at: 160, limits: [
      { ...original.limits[0], percent: 61 }, { ...original.limits[1], percent: 45 }, original.limits[2],
    ] });
    provider.mergeEvent(event(73), 160);
    expect(provider.peek()?.limits[0].percent).toBe(61);
  });

  it('事件后挂起请求失败，退避从完成时起算，过期后台旧样本仍不能覆盖事件', async () => {
    let now = 90;
    const pending = deferredUsage();
    const fetcher = vi.fn(async (): Promise<UsageInfo | null> => sample(73, 100))
      .mockImplementationOnce(() => pending.promise);
    const provider = new UsageProvider(fetcher, () => now);
    const result = provider.get();
    provider.mergeEvent(event(61), 150);
    now = 170;
    pending.resolve(null);
    expect(await result).toEqual(sample(61, 150));
    now += 29_999;
    expect(await provider.get()).toEqual(sample(61, 150));
    expect(fetcher).toHaveBeenCalledOnce();
    now++;
    expect(await provider.get()).toEqual(sample(61, 150));
    await provider.waitForRefresh();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(provider.peek()).toEqual(sample(61, 150));
  });

  it('先收到事件仍可首次补采，后续事件和旧回执均不移动三分钟轮末边界', async () => {
    let now = 1000;
    const first = sample(15, now);
    const fresh = sample(50, now + 180_000);
    const fetcher = vi.fn(async () => fresh).mockResolvedValueOnce(first).mockResolvedValueOnce(sample(73, now + 5));
    const provider = new UsageProvider(fetcher, () => now);
    provider.mergeEvent(event(10), now - 1);
    expect(await provider.afterTurn()).toBe(first);
    expect(fetcher).toHaveBeenCalledOnce();
    provider.mergeEvent(event(61), now + 10);
    now += 20;
    expect(await provider.get(true)).toEqual(sample(61, 1010));
    now += 179_979;
    expect(await provider.afterTurn()).toEqual(sample(61, 1010));
    expect(fetcher).toHaveBeenCalledTimes(2);
    now++;
    expect(await provider.afterTurn()).toBe(fresh);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('无校验回调时保留第二参数时钟、缓存过期后台刷新和轮末最小间隔', async () => {
    let now = 1000;
    const first = sample(12, now);
    const second = sample(24, now + 60_000);
    // 轮末的第三次成功采集发生在事件之后，不能复用第二次响应的旧时间。
    const third = sample(24, now + 60_002);
    const fetcher = vi.fn(async () => third).mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const provider = new UsageProvider(fetcher, () => now);
    expect(await provider.get()).toBe(first);
    now += 59_999;
    expect(await provider.get()).toBe(first);
    expect(fetcher).toHaveBeenCalledOnce();
    now++;
    expect(await provider.get()).toBe(first);
    await provider.waitForRefresh();
    expect(provider.peek()).toBe(second);
    provider.mergeEvent(event(32), ++now);
    expect(await provider.afterTurn(2)).toEqual(sample(32, now));
    expect(fetcher).toHaveBeenCalledTimes(2);
    now++;
    expect(await provider.afterTurn(2)).toBe(third);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('未取得有效代次或校验抛错时各入口拒绝显示、合并和请求，恢复后只见原值', async () => {
    let generation: number | undefined;
    let fail = false;
    const gate = vi.fn(() => {
      if (fail) throw new Error('模拟不可读');
      return generation;
    });
    const fetcher = vi.fn(async () => sample(73, 2));
    const provider = new UsageProvider(fetcher, undefined, gate);
    expect(await provider.get()).toBeNull();
    generation = 1;
    provider.mergeEvent(event(41), 1);
    expect(provider.peek()).toEqual(sample(41, 1));
    for (generation of [undefined, 0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1, 1]) {
      fail = generation === 1;
      expect(provider.peek()).toBeNull();
      expect(await provider.get()).toBeNull();
      expect(await provider.get(true)).toBeNull();
      expect(await provider.afterTurn()).toBeNull();
      provider.mergeEvent(event(61), 2);
      provider.mergeEvent(event(83), 3);
    }
    expect(fetcher).not.toHaveBeenCalled();
    fail = false;
    expect(provider.peek()).toEqual(sample(41, 1));
  });

  it.each(['成功', '空值', '异常'])('等待期间同代失去身份证据，迟到%s不回退、不续期、不更新轮末时间', async result => {
    let now = 1000;
    let generation: number | undefined = 4;
    const old = deferredUsage();
    const next = deferredUsage();
    const fetcher = vi.fn(() => next.promise).mockImplementationOnce(() => old.promise.then(value => {
      if (result === '异常') throw new Error('模拟失败');
      return value;
    }));
    const gate = vi.fn(() => generation);
    const provider = new UsageProvider(fetcher, () => now, gate);
    provider.mergeEvent(event(41));
    now += 59_999;
    gate.mockClear();
    const pending = provider.get(true);
    expect(gate).toHaveBeenCalledOnce();
    generation = undefined;
    old.resolve(result === '空值' ? null : sample(73, now));
    expect(await pending).toBeNull();
    expect(gate).toHaveBeenCalledTimes(2);
    expect(provider.peek()).toBeNull();
    generation = 4;
    now++;
    expect(await provider.get()).toEqual(sample(41, 1000));
    expect(fetcher).toHaveBeenCalledTimes(2);
    const turn = provider.afterTurn();
    next.resolve(sample(42, now));
    expect(await turn).toEqual(sample(42, now));
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each(['暂时失证', '换代', '重置'])('%s后同一实例可立即重新请求，旧结果和 finally 不影响新请求', async reason => {
    let generation: number | undefined = 7;
    const old = deferredUsage();
    const next = deferredUsage();
    const fetcher = vi.fn(() => next.promise).mockImplementationOnce(() => old.promise);
    const provider = new UsageProvider(fetcher, () => 1000, () => generation);
    provider.mergeEvent(event(41));
    const first = provider.afterTurn();
    if (reason === '暂时失证') {
      generation = undefined;
      expect(provider.peek()).toBeNull();
      generation = 7;
      expect(provider.peek()).toEqual(sample(41, 1000));
    } else {
      if (reason === '换代') generation++;
      else provider.reset();
      expect(provider.peek()).toBeNull();
    }
    const second = provider.get(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
    old.resolve(sample(73, 1001));
    expect(await first).toBeNull();
    expect(provider.peek()).toEqual(reason === '暂时失证' ? sample(41, 1000) : null);
    const joined = provider.afterTurn();
    expect(fetcher).toHaveBeenCalledTimes(2);
    const fresh = sample(27, 1002);
    next.resolve(fresh);
    expect(await second).toBe(fresh);
    expect(await joined).toBe(fresh);
    expect(provider.peek()).toBe(fresh);
  });

  it('等待结束才发现数字代次变化，旧结果和之前成功的缓存、轮末时间一起失效', async () => {
    let generation = 2;
    const old = deferredUsage();
    const fresh = sample(28, 1002);
    const fetcher = vi.fn(async (): Promise<UsageInfo | null> => fresh)
      .mockResolvedValueOnce(sample(41, 1000)).mockImplementationOnce(() => old.promise);
    const provider = new UsageProvider(fetcher, () => 1000, () => generation);
    expect(await provider.get()).toEqual(sample(41, 1000));
    const result = provider.get(true);
    generation++;
    old.resolve(sample(73, 1001));
    expect(await result).toBeNull();
    expect(provider.peek()).toBeNull();
    expect(await provider.afterTurn()).toBe(fresh);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('新代首次事件不继承旧代的每周和按模型额度，首次读取也不能命中旧 TTL', async () => {
    let generation = 1;
    const first: UsageInfo = { at: 1000, limits: [
      { kind: 'weekly', percent: 20, severity: 'normal', resetsAt: null, shares: [{ model: 'Mock', percent: 15 }] },
      { kind: 'scoped', percent: 30, severity: 'normal', resetsAt: null, model: 'Mock', allowance: 50 },
    ] };
    const fetcher = vi.fn(async () => sample(24, 1003)).mockResolvedValueOnce(first);
    const provider = new UsageProvider(fetcher, () => 1000, () => generation);
    expect(await provider.get()).toBe(first);
    provider.mergeEvent({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'seven_day', utilization: 0.2 } });
    expect(provider.peek()?.limits[0].kind).toBe('weekly');
    expect(provider.peek()?.limits).toEqual(first.limits);
    generation++;
    provider.mergeEvent(event(41), 1001);
    expect(provider.peek()).toEqual(sample(41, 1001));
    generation++;
    expect(await provider.get()).toEqual(sample(24, 1003));
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('同代普通失败保留原值和采样时间，失败退避 30 秒且不重算上次成功时间', async () => {
    let now = 1000;
    const first = sample(41, now);
    const fetcher = vi.fn(async (): Promise<UsageInfo | null> => null)
      .mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('模拟失败'));
    const provider = new UsageProvider(fetcher, () => now, () => 1);
    expect(await provider.get()).toBe(first);
    now += 10_000;
    expect(await provider.get(true)).toBe(first);
    now += 29_999;
    expect(await provider.get()).toBe(first);
    expect(fetcher).toHaveBeenCalledTimes(2);
    now++;
    expect(await provider.get()).toBe(first);
    await provider.waitForRefresh();
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(provider.peek()).toBe(first);
    expect(await provider.afterTurn(40_000)).toBe(first);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });
});

describe('独立 Claude 账号额度（隔离守卫与虚拟机桥接）', () => {
  let prevHome: string | undefined;
  let tmp: string | undefined;

  afterEach(() => {
    if (prevHome === undefined) delete process.env.COSYEE_HOME;
    else process.env.COSYEE_HOME = prevHome;
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  });

  it('fetchUsage 对独立目录直接返回 null（不启动本机 claude）', async () => {
    prevHome = process.env.COSYEE_HOME;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-usage-iso-'));
    process.env.COSYEE_HOME = tmp;
    const isoDir = path.join(isolatedAccountsRoot('claude'), 'iso1');
    fs.mkdirSync(isoDir, { recursive: true });
    cpSpies.spawn.mockClear();
    expect(await fetchUsage(isoDir)).toBeNull();
    expect(cpSpies.spawn).not.toHaveBeenCalled();
  });

  it('quotaInfoToUsage 将引擎层 QuotaInfo 转为 UsageInfo', () => {
    const account = { machine: 'local', type: 'claude', accountId: 'iso1' };
    const quota: QuotaInfo = {
      account,
      asOf: 123456,
      windows: [
        { id: 'session', label: '5h', usedPercent: 42, resetsAt: 200000 },
        { id: 'weekly_all', label: '7d', usedPercent: 85, resetsAt: 300000 },
        { id: 'weekly_scoped:sonnet', label: 'Sonnet', usedPercent: 100 },
      ],
    };
    const info = quotaInfoToUsage(quota);
    expect(info).toEqual({
      at: 123456,
      limits: [
        { kind: 'session', percent: 42, severity: 'normal', resetsAt: 200000 },
        { kind: 'weekly', percent: 85, severity: 'warning', resetsAt: 300000 },
        { kind: 'scoped', percent: 100, severity: 'critical', resetsAt: null, model: 'Sonnet', allowance: null },
      ],
    });
    expect(quotaInfoToUsage({ account, asOf: 1, windows: [] })).toBeNull();
    expect(quotaInfoToUsage(null)).toBeNull();
  });

  it('fetchIsolatedClaudeQuota：未绑节点返回 null；定时采集只在 egress=ok 时执行；主动刷新可拉起 idle 但虚拟机未运行返回 null', async () => {
    const sampleQuota: QuotaInfo = {
      account: { machine: 'local', type: 'claude', accountId: 'iso1' },
      asOf: 5000,
      windows: [{ id: 'five_hour', label: '5h', usedPercent: 30, resetsAt: 9000 }],
    };
    const makeBridge = (overrides: Partial<VmQuotaBridge> = {}) => {
      const vmRunning = vi.fn(async () => true);
      const quota = vi.fn(async () => sampleQuota);
      const bridge: VmQuotaBridge = {
        namespaceOf: () => 'ns-1',
        egressInfo: () => ({ mode: 'proxy', state: 'ok' }),
        vmRunning,
        quota,
        ...overrides,
      };
      return { bridge, vmRunning, quota };
    };

    expect(await fetchIsolatedClaudeQuota(undefined, 'iso1', true)).toBeNull();

    const unbound = makeBridge({ namespaceOf: () => null });
    expect(await fetchIsolatedClaudeQuota(unbound.bridge, 'iso1', true)).toBeNull();
    expect(unbound.vmRunning).not.toHaveBeenCalled();
    expect(unbound.quota).not.toHaveBeenCalled();

    const schedIdle = makeBridge({ egressInfo: () => ({ mode: 'proxy', state: 'idle' }) });
    expect(await fetchIsolatedClaudeQuota(schedIdle.bridge, 'iso1', false)).toBeNull();
    expect(schedIdle.vmRunning).not.toHaveBeenCalled();
    expect(schedIdle.quota).not.toHaveBeenCalled();

    const schedOk = makeBridge();
    const okRes = await fetchIsolatedClaudeQuota(schedOk.bridge, 'iso1', false);
    expect(okRes?.limits).toHaveLength(1);
    expect(okRes?.limits[0]).toMatchObject({ kind: 'session', percent: 30, resetsAt: 9000 });
    expect(schedOk.quota).toHaveBeenCalledTimes(1);

    const manualStopped = makeBridge({
      egressInfo: () => ({ mode: 'proxy', state: 'idle' }),
      vmRunning: vi.fn(async () => false),
    });
    expect(await fetchIsolatedClaudeQuota(manualStopped.bridge, 'iso1', true)).toBeNull();
    expect(manualStopped.quota).not.toHaveBeenCalled();

    const manualIdleOk = makeBridge({ egressInfo: () => ({ mode: 'proxy', state: 'idle' }) });
    const manualRes = await fetchIsolatedClaudeQuota(manualIdleOk.bridge, 'iso1', true);
    expect(manualRes?.limits[0]).toMatchObject({ kind: 'session', percent: 30 });
    expect(manualIdleOk.quota).toHaveBeenCalledTimes(1);
  });
});
