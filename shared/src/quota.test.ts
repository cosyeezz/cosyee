import { describe, expect, it } from 'vitest';
import {
  classifyAgyWindow,
  classifyCodexWindow,
  codexWindowLabel,
  dropExpiredQuotaWindows,
  isQuotaWindowExpired,
  QUOTA_FIVE_HOURS_MS,
  QUOTA_WEEK_MS,
  quotaRemainTone,
  quotaSeverity,
  selectAgyBoardWindows,
  selectCodexBoardWindows,
  shortQuotaWindowLabel,
} from './quota.ts';

describe('quotaSeverity / quotaRemainTone 唯一阈值（75% 黄 / 90% 红）', () => {
  it.each([
    [0, 'normal'],
    [74, 'normal'],
    [75, 'warning'],
    [89, 'warning'],
    [90, 'critical'],
    [100, 'critical'],
  ] as const)('已用 %i%% → %s', (used, expected) => {
    expect(quotaSeverity(used)).toBe(expected);
  });

  it.each([
    [100, 'ok'],
    [26, 'ok'],
    [25, 'warn'],
    [11, 'warn'],
    [10, 'danger'],
    [0, 'danger'],
  ] as const)('剩余 %i%% → %s', (remain, expected) => {
    expect(quotaRemainTone(remain)).toBe(expected);
  });

  it('上游明确给出的状态只加重、不减轻颜色', () => {
    expect(quotaSeverity(42, 'critical')).toBe('critical');
    expect(quotaSeverity(42, 'warning')).toBe('warning');
    expect(quotaSeverity(80, 'normal')).toBe('warning');
    expect(quotaSeverity(95, 'warning')).toBe('critical');
    expect(quotaSeverity(42, '未知')).toBe('normal');
  });

  it('无数据或非有限值安全降级为 normal / ok', () => {
    for (const bad of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(quotaSeverity(bad)).toBe('normal');
      expect(quotaRemainTone(bad)).toBe('ok');
    }
  });
});

describe('窗口分类、过期与看板筛选', () => {
  it('过期判断：resetsAt <= now 过期，null / undefined 不过期', () => {
    const now = 1_700_000_000_000;
    expect(isQuotaWindowExpired(now - 1, now)).toBe(true);
    expect(isQuotaWindowExpired(now, now)).toBe(true);
    expect(isQuotaWindowExpired(now + 1, now)).toBe(false);
    expect(isQuotaWindowExpired(null, now)).toBe(false);
    expect(isQuotaWindowExpired(undefined, now)).toBe(false);

    const kept = dropExpiredQuotaWindows(
      [{ id: 'a', resetsAt: now - 1 }, { id: 'b', resetsAt: now }, { id: 'c', resetsAt: now + 10 }, { id: 'd', resetsAt: null }],
      now,
    );
    expect(kept.map((x) => x.id)).toEqual(['c', 'd']);
  });

  it('Codex 窗口名称与分类', () => {
    expect(codexWindowLabel(300, 'primary')).toBe('5 小时');
    expect(codexWindowLabel(10080, 'secondary')).toBe('每周');
    expect(codexWindowLabel(45, 'primary')).toBe('45 分钟');
    expect(codexWindowLabel(720, 'primary')).toBe('12 小时');
    expect(codexWindowLabel(2880, 'secondary')).toBe('2 天');
    expect(codexWindowLabel(null, 'primary')).toBe('5 小时');
    expect(codexWindowLabel(null, 'secondary')).toBe('每周');

    expect(classifyCodexWindow(300, 'primary')).toEqual({ kind: 'session', windowMs: QUOTA_FIVE_HOURS_MS });
    expect(classifyCodexWindow(10080, 'secondary')).toEqual({ kind: 'weekly', windowMs: QUOTA_WEEK_MS });
    expect(classifyCodexWindow(null, 'primary')).toEqual({ kind: 'session', windowMs: QUOTA_FIVE_HOURS_MS });
    expect(classifyCodexWindow(null, 'secondary')).toEqual({ kind: 'weekly', windowMs: QUOTA_WEEK_MS });
  });

  it('Antigravity 窗口分类与看板筛选', () => {
    expect(classifyAgyWindow('5h')).toMatchObject({ kind: 'session', label: '5h', rank: 0 });
    expect(classifyAgyWindow('weekly')).toMatchObject({ kind: 'weekly', label: '本周', rank: 1 });
    for (const week of ['7d', 'seven_day', 'rolling_week']) expect(classifyAgyWindow(week)).toMatchObject({ kind: 'weekly', label: '本周' });
    expect(classifyAgyWindow('custom')).toMatchObject({ kind: 'scoped', label: 'custom', rank: 2 });

    expect(shortQuotaWindowLabel('5 小时')).toBe('5h');
    expect(shortQuotaWindowLabel('每周')).toBe('7d');
    expect(shortQuotaWindowLabel('本周')).toBe('7d');

    const agy = [
      { label: '本周', group: 'Claude · GPT' },
      { label: '本周', group: 'Gemini' },
      { label: '5h', group: 'Gemini' },
      { label: 'custom', group: 'Gemini' },
    ];
    expect(selectAgyBoardWindows(agy).map((w) => `${w.group}:${w.label}`)).toEqual(['Gemini:5h', 'Gemini:本周']);

    const codex = [
      { label: '每周', group: 'codex' },
      { label: '5 小时', group: 'codex' },
      { label: '5 小时', group: 'other' },
    ];
    expect(selectCodexBoardWindows(codex).map((w) => `${w.group}:${w.label}`)).toEqual(['codex:5 小时', 'codex:每周']);
  });
});
