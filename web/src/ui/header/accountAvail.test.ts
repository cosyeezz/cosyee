import { describe, expect, it } from 'vitest';
import type { QuotaWindow } from '../sidebar/AccountQuota';
import { accountAvail, availText, recommendAccount } from './accountAvail';

const NOW = new Date(2026, 11, 2, 12, 0, 0).getTime();
const H = 3_600_000;
it('拒绝独立于红色阈值；重置后不阻挡其余窗口', () => {
  const denied = { key: 's', label: '5h', percent: 42, severity: 'critical' as const, rejected: true, resetsAt: 100 };
  const high = { ...denied, key: 'w', percent: 91, rejected: false, resetsAt: null };
  const target = { id: 'b', quota: [high, denied] };
  expect(accountAvail(target, 99).state).toBe('out');
  expect(recommendAccount([target], null, 99)).toBeNull();
  expect(accountAvail(target, 100)).toMatchObject({ state: 'low', remain: 9 });
  expect(recommendAccount([target], null, 100)).toBe('b');
});

const info = (...ls: [kind: 'session' | 'weekly', percent: number, resetsAt: number | null][]): QuotaWindow[] =>
  ls.map(([key, percent, resetsAt]) => ({ key, label: key === 'session' ? '5h' : '本周', percent, severity: 'normal', resetsAt }));

describe('accountAvail', () => {
  const windowOf = (percent: number, resetsAt: number) => ({
    key: 'm1', label: 'M1', percent, severity: 'normal' as const, resetsAt,
  });

  it.each([
    [40, 'ok', 60],
    [85, 'low', 15],
    [100, 'out', 0],
  ] as const)('QuotaWindow[] 已用 %i%% 时为 %s', (percent, state, remain) => {
    const v = accountAvail({ quota: [windowOf(percent, NOW + H)] }, NOW);
    expect(v).toMatchObject({ state, remain });
    if (state === 'out') expect(v.until).toBe(NOW + H);
  });

  it('QuotaWindow[] 忽略已到重置时间的用尽窗口', () => {
    const quota = [windowOf(100, NOW), { ...windowOf(30, NOW + H), key: 'm2' }];
    expect(accountAvail({ quota }, NOW)).toMatchObject({ state: 'ok', remain: 70 });
  });

  it('5h 余 100% 但本周用尽：已用尽，恢复时间取本周重置', () => {
    const v = accountAvail({ quota: info(['session', 0, NOW + H], ['weekly', 100, NOW + 30 * H]) }, NOW);
    expect(v.state).toBe('out');
    expect(v.until).toBe(NOW + 30 * H);
    expect(availText(v, undefined, NOW)).toMatch(/^已用尽 · .+恢复$/);
  });

  it('多个窗口用尽：恢复时间取最晚的那个；有窗口不知道重置时间则为 null', () => {
    expect(accountAvail({ quota: info(['session', 100, NOW + H], ['weekly', 100, NOW + 5 * H]) }, NOW).until).toBe(NOW + 5 * H);
    const v = accountAvail({ quota: info(['session', 100, NOW + H], ['weekly', 100, null]) }, NOW);
    expect(v.until).toBeNull();
    expect(availText(v, undefined, NOW)).toBe('已用尽');
  });

  it('已过重置时间的窗口不计入', () => {
    const v = accountAvail({ quota: info(['session', 100, NOW - 1], ['weekly', 40, NOW + H]) }, NOW);
    expect(v.state).toBe('ok');
    expect(v.remain).toBe(60);
  });

  it('瓶颈剩余 < 20 为偏低；其余可用', () => {
    expect(availText(accountAvail({ quota: info(['session', 85, null]) }, NOW))).toBe('偏低 · 余 15%');
    expect(availText(accountAvail({ quota: info(['session', 20, null], ['weekly', 50, null]) }, NOW))).toBe('可用 · 余 50%');
  });

  it('读取中 / 无数据 / 不可选', () => {
    expect(availText(accountAvail({}))).toBe('读取额度…');
    expect(availText(accountAvail({ quota: null }))).toBe('无额度信息');
    expect(availText(accountAvail({ quota: info() }))).toBe('无额度信息');
    expect(availText(accountAvail({ disabled: true, quota: info(['session', 0, null]) }), '未登录')).toBe('未登录');
  });
});

describe('recommendAccount', () => {
  it('跳过当前账号与用尽账号，取瓶颈剩余最多的', () => {
    const targets = [
      { id: 'a', quota: info(['session', 0, null]), current: true },
      { id: 'b', quota: info(['session', 0, NOW + H], ['weekly', 100, NOW + 9 * H]) },
      { id: 'c', quota: info(['session', 60, null]) },
      { id: 'd', quota: info(['session', 30, null]) },
      { id: 'e', quota: null },
    ];
    expect(recommendAccount(targets, null, NOW)).toBe('d');
    expect(recommendAccount(targets, 'd', NOW)).toBe('c');
  });

  it('没有可用的返回 null', () => {
    expect(recommendAccount([{ id: 'a', quota: null }, { id: 'b', disabled: true }], 'x', NOW)).toBeNull();
  });
});
