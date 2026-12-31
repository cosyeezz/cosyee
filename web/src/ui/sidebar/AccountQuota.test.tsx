// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { accountAvail, availText, recommendAccount } from '../header/accountAvail';
import { remainPct } from '../header/SwitchAccountDialog';
import { snapshotUsageForMeter, UsageMeter } from '../usage/UsageMeter';
import { AccountAvailRow } from '../header/AccountAvailRow';
import { QuotaBoard } from './QuotaBoard';
import { accountDisplayMeta } from '../manage/client';
import { CardQuota } from './AccountQuota';
import { AgyCardBody, ClaudeCardBody, CodeBuddyCardBody, CodexCardBody, DshCardBody, PiCardBody } from './AccountCard';
import { createAccountSnapshotMock } from '../../dev/accountSnapshotMock';
import { accountLists } from '../../core/accountView';
import { useEngineAccountLists } from '../../app/useEngineData';
import type { AccountSnapshot } from '@cosyee/shared';
import { buildBoard, snapshotDisplay } from './quotaBoardData';
import { displayWindows, meterInfo } from './AccountQuota';
import type { AccountEntry, AccountRow, UnifiedQuotaSnapshot, CodeBuddyCredits } from '@cosyee/shared';
import { AccountQuota, CodeBuddyQuotaView, KiroQuotaView, windowTone, remainingOf, tightestWindow, type QuotaWindow } from './AccountQuota';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function renderText(el: React.ReactElement, check?: (host: HTMLElement) => void): string {
  const host = document.createElement('div');
  const root = createRoot(host);
  act(() => root.render(el));
  check?.(host);
  const text = host.textContent ?? '';
  act(() => root.unmount());
  return text;
}

it.each([
  [0, undefined, false, 300, 'ok', 100, null, 'a'],
  [42, undefined, false, 300, 'ok', 58, null, 'a'],
  [79.5, undefined, false, 300, 'ok', 21, null, 'a'],
  [80, undefined, false, 300, 'ok', 20, null, 'a'],
  [98, undefined, false, 300, 'low', 2, null, 'a'],
  [99.4, undefined, false, 300, 'low', 1, null, 'a'],
  [99.5, undefined, false, 300, 'low', 1, null, 'a'],
  [99.8, undefined, false, 300, 'out', 0, 300, null],
  [100, undefined, false, 300, 'out', 0, 300, null],
  [99.8, 20, false, 300, 'out', 0, 300, null],
  [80, 80, false, 300, 'ok', 20, null, 'a'],
  [80, 80, false, 100, 'ok', 20, null, 'a'],
  [42, 20, true, 300, 'out', 58, 300, null],
] as const)('全已知窗口 %s / %s，拒绝 %s，重置 %s', (percent, second, rejected, resetsAt, state, remain, until, recommended) => {
  const quota: QuotaWindow[] = [{ key: 'session', label: '5h', percent, rejected, resetsAt, severity: 'normal' }];
  if (second !== undefined) quota.push({ key: 'weekly', label: '7d', percent: second, resetsAt: 200, severity: 'normal' });
  expect(accountAvail({ quota }, 10)).toMatchObject({ state, remain, until, bottleneck: { key: 'session' } });
  expect(recommendAccount([{ id: 'a', quota }], null, 10)).toBe(recommended);
});

it.each(['不可用', '未展示预警', '未展示拒绝'] as const)('看板主窗口余量和全局风险：%s', async mode => {
  const now = Date.now();
  const mock = createAccountSnapshotMock(new URLSearchParams('quota=ok'), now);
  const snapshot: AccountSnapshot = await (await mock.fetch('/api/accounts/snapshot')).json();
  const row = snapshot.rows.find(r => r.unifiedQuota.family === 'claude')!;
  const base = { sampledAt: now, resetsAt: null, unavailableReason: null, rejected: false };
  row.unifiedQuota.windows = [
    { ...base, kind: 'session', key: 'session', label: '5h', usedPercent: 20, severity: 'normal' },
    { ...base, kind: 'scoped', key: 'model', label: '模型专属', usedPercent: 90, severity: 'warning',
      rejected: mode !== '未展示预警', unavailableReason: mode === '不可用' ? 'no_data' : null },
  ];
  const board = buildBoard({ ...snapshotDisplay([row]), now, claude: [{ id: row.id, loggedIn: true } as AccountEntry],
    agy: null, codex: null, codebuddy: null, dsh: null })[0].rows[0];
  expect(board.lines?.map(line => line.key)).toEqual(['session']);
  expect(board.left).toBe(80);
  expect(board.issue).toBe(mode === '未展示拒绝' ? '上游拒绝' : undefined);
  expect(board.severity).toBe(mode === '不可用' ? 'normal' : mode === '未展示预警' ? 'warning' : 'critical');
});

it('看板不拿未展示的实时窗口替代已过期主窗口，未知余量排在已知之后', async () => {
  const now = Date.now();
  const mock = createAccountSnapshotMock(new URLSearchParams('quota=ok'), now);
  const snapshot: AccountSnapshot = await (await mock.fetch('/api/accounts/snapshot')).json();
  const row = snapshot.rows.find(r => r.unifiedQuota.family === 'claude')!;
  const base = { sampledAt: now, unavailableReason: null, rejected: false, severity: 'normal' as const };
  row.unifiedQuota.windows = [
    { ...base, kind: 'session', key: 'session', label: '5h', usedPercent: 10, resetsAt: now },
    { ...base, kind: 'scoped', key: 'model', label: '模型专属', usedPercent: 90, resetsAt: null },
  ];
  const known = structuredClone(row);
  known.id = 'known';
  known.unifiedQuota.windows[0].resetsAt = null;
  const rows = [row, known];
  const board = buildBoard({ ...snapshotDisplay(rows), now,
    claude: rows.map(r => ({ id: r.id, loggedIn: true } as AccountEntry)),
    agy: null, codex: null, codebuddy: null, dsh: null })[0].rows;
  expect(board.find(r => r.key === `c:${row.id}`)?.left).toBeNull();
  expect(board.map(r => r.left)).toEqual([90, null]);
});

it.each([null, 100])('过期窗口 %s 不影响余量和阻断', async usedPercent => {
  const now = Date.now();
  const mock = createAccountSnapshotMock(new URLSearchParams('quota=ok'), now);
  const snapshot: AccountSnapshot = await (await mock.fetch('/api/accounts/snapshot')).json();
  const row = snapshot.rows.find(r => r.unifiedQuota.family === 'claude')!;
  const base = { sampledAt: now, severity: 'normal' as const, unavailableReason: null };
  row.unifiedQuota.windows = [
    { ...base, kind: 'session', key: 'session', label: '5h', resetsAt: now, usedPercent, rejected: usedPercent !== null },
    { ...base, kind: 'weekly', key: 'weekly', label: '7d', resetsAt: null, usedPercent: 20, rejected: false },
  ];
  const board = buildBoard({ ...snapshotDisplay([row]), now, claude: [{ id: row.id, loggedIn: true } as AccountEntry],
    agy: null, codex: null, codebuddy: null, dsh: null })[0].rows[0];
  expect(board.left).toBe(80);
  expect(board.issue).toBeUndefined();
  expect(tightestWindow(displayWindows(row.unifiedQuota), now)?.key).toBe('weekly');
});

it('未知窗口保留在详情与看板，混合已知值也不排序、推荐或触发低余量警告；真实零仍可推荐', async () => {
  const now = Date.now();
  const mock = createAccountSnapshotMock(new URLSearchParams('quota=ok'), now);
  const snapshot: AccountSnapshot = await (await mock.fetch('/api/accounts/snapshot')).json();
  const row = snapshot.rows.find(r => r.unifiedQuota.family === 'claude')!;
  const q = row.unifiedQuota;
  const unknown = { kind: 'session' as const, key: 'session', label: '5h', resetsAt: null, sampledAt: now,
    severity: 'normal' as const, unavailableReason: null, usedPercent: null, rejected: false };
  q.windows = [unknown];
  const state = { status: 'ok' as const, info: meterInfo(q) };
  const detail = renderText(<CardQuota.Provider value={q}><AccountQuota state={state} /></CardQuota.Provider>);
  expect(detail).toContain('未知');
  expect(detail).not.toContain('%');
  expect(state.info.limits).toEqual([]);
  q.windows.push({ ...unknown, key: 'weekly', kind: 'weekly', label: '本周', usedPercent: 99 });
  const quota = displayWindows(q);
  expect(tightestWindow(quota, now)).toBeNull();
  expect(accountAvail({ quota }, now).state).toBe('unknown');
  expect(remainPct(quota, now)).toBeNull();
  expect(recommendAccount([{ id: 'a', quota }], null, now)).toBeNull();
  const groups = buildBoard({ ...snapshotDisplay([row]), now, claude: [{ id: row.id, loggedIn: true } as AccountEntry],
    agy: null, codex: null, codebuddy: null, dsh: null });
  expect(groups[0].rows[0].left).toBeNull();
  expect(renderText(<QuotaBoard groups={groups} loading={false} updatedAt={now} now={now} card={() => ({})} onRefresh={() => {}} empty={null} footer={null} />)).toContain('未知');
  q.windows = [{ ...unknown, usedPercent: 0 }, { ...unknown, key: 'old', resetsAt: now }];
  const zero = displayWindows(q);
  expect(remainPct(zero, now)).toBe(100);
  expect(recommendAccount([{ id: 'a', quota: zero }], null, now)).toBe('a');
});

it.each([
  ['已用尽＋未知', 100, false, null, false, 'out', '已用尽', 'session'],
  ['拒绝＋未知', 42, true, null, false, 'out', '上游拒绝', 'session'],
  ['未知且拒绝', null, true, 20, false, 'out', '上游拒绝', 'session'],
  ['仅未知且拒绝', null, true, undefined, false, 'out', '上游拒绝', 'session'],
  ['用尽＋未知且拒绝', 100, false, null, true, 'out', '上游拒绝', 'weekly'],
  ['正常＋未知', 20, false, null, false, 'unknown', '无额度信息', undefined],
  ['全部已知', 20, false, 40, false, 'ok', '可用', 'weekly'],
] as const)('%s：换号、紧凑条和看板共用阻断结论，缺值不推算余量', (name, first, denied, second, otherDenied, state, reason, tight) => {
  const now = 1000;
  const reset = now + 3600000;
  const q: UnifiedQuotaSnapshot = { family: 'claude', sampledAt: now, unavailableReason: null, windows: [
    { key: 'session', kind: 'session', label: '5h', usedPercent: first, rejected: denied, resetsAt: reset, sampledAt: now, severity: 'normal', unavailableReason: null },
  ] };
  if (second !== undefined) q.windows.push({ key: 'weekly', kind: 'weekly', label: '本周', usedPercent: second,
    rejected: otherDenied, resetsAt: null, sampledAt: now, severity: 'normal', unavailableReason: null });
  const quota = displayWindows(q);
  const avail = accountAvail({ quota }, now);
  const until = state === 'out' && !otherDenied ? reset : null;
  expect(avail).toMatchObject({ state, until, remain: state === 'ok' ? 60 : null });
  expect(availText(avail, undefined, now)).toContain(reason);
  expect(availText(avail, undefined, now).includes('恢复')).toBe(until !== null);
  expect(renderText(<AccountAvailRow compact label={name} avail={avail} now={now} />)).toContain(reason);
  expect(tightestWindow(quota, now)?.key).toBe(tight);
  expect(tightestWindow([...quota].reverse(), now)?.key).toBe(tight);
  expect(remainPct(quota, now)).toBe(state === 'ok' ? 60 : null);
  expect(recommendAccount([{ id: 'a', quota }], null, now)).toBe(state === 'ok' ? 'a' : null);
  const row: AccountRow = { id: 'a', family: 'claude', name: null, label: '', plan: null, active: true, disabled: false,
    isDefault: true, maxRuns: 1, delegateDefault: false, displayGroupId: null, showInQuota: true,
    login: { status: 'loggedIn', checkedAt: now, expiresAt: null, lastLoginAt: null }, place: 'host', unifiedQuota: q,
    quota: { status: 'ok', checkedAt: now, fetchedAt: now } };
  const board = buildBoard({ ...snapshotDisplay([row]), now, claude: [{ id: 'a', loggedIn: true } as AccountEntry],
    agy: null, codex: null, codebuddy: null, dsh: null })[0].rows[0];
  expect(board.left).toBe(state === 'ok' ? 60 : null);
  if (state === 'out') {
    expect(board).toMatchObject({ issue: reason, severity: 'critical' });
    if (!otherDenied) expect(accountAvail({ quota }, reset).state).not.toBe('out');
  }
});

it('显示对照：订阅显示剩余，月额度显示已用和上限', () => {
  const info = { at: 1, limits: [{ kind: 'session' as const, percent: 42, severity: 'critical' as const, resetsAt: null }] };
  const window = { kind: 'session', key: 's', label: '5h', usedPercent: 42, severity: 'critical', rejected: false,
    resetsAt: null, sampledAt: 1, unavailableReason: null } as const;
  const q: UnifiedQuotaSnapshot = { family: 'claude', windows: [window], sampledAt: 1, unavailableReason: null };
  expect(renderText(<CardQuota.Provider value={q}><AccountQuota state={{ status: 'ok', info }} /></CardQuota.Provider>)).toContain('剩余58%');
  const balance = { used: 42, limit: 100, subscription: 'Pro', resetsAt: null };
  expect(renderText(<CardQuota.Provider value={{ ...q, family: 'kiro', windows: [{ ...window, value: '42 / 100' }] }}>
    <KiroQuotaView state={{ status: 'ok', info: balance }} /></CardQuota.Provider>)).toContain('已用42 / 100');
});

it.each(['claude', 'kiro', 'agy', 'codex', 'codebuddy', 'dsh', 'pi'] as const)('统一展示数据：%s', family => {
  const q: UnifiedQuotaSnapshot = { family, sampledAt: 10, unavailableReason: null, windows: [{
    kind: 'session', key: 'session', label: '5h', resetsAt: null, sampledAt: 10, severity: 'critical',
    unavailableReason: null, usedPercent: 42, rejected: family === 'claude',
  }] };
  if (family === 'pi') q.windows = [];
  if (family === 'dsh') q.windows[0] = { ...q.windows[0], kind: 'balance', usedPercent: null, amount: 0 };
  const ws = displayWindows(q);
  const avail = accountAvail({ quota: ws }, 11);
  if (family === 'pi' || family === 'dsh') {
    expect(avail.windows).toEqual([]); expect(meterInfo(q).limits).toEqual([]); return;
  }
  expect(ws[0]).toMatchObject({ percent: 42, severity: 'critical' });
  expect(avail.windows[0]).toMatchObject({ remain: 58, severity: 'critical' });
  if (family !== 'claude') return;
  const row: AccountRow = { id: 'a', family, name: null, label: '', plan: null, active: true, disabled: false,
    isDefault: true, maxRuns: 1, delegateDefault: false, displayGroupId: null, showInQuota: true,
    login: { status: 'loggedIn', checkedAt: 10, expiresAt: null, lastLoginAt: null }, place: 'host', unifiedQuota: q,
    quota: { status: 'ok', checkedAt: 10, fetchedAt: 10 } };
  expect(snapshotUsageForMeter(row, 11)?.limits[0]).toMatchObject({ percent: 42, severity: 'critical' });
  const board = buildBoard({ ...snapshotDisplay([row]), now: 11, claude: [{ id: 'a', loggedIn: true } as AccountEntry],
    agy: null, codex: null, codebuddy: null, dsh: null });
  expect(board[0].rows[0].lines?.[0]).toMatchObject({ left: 58, severity: 'critical' });
});

it('DeepSeek 在看板和管理列表保留所有币种，首个钱包为空不代表账号余额不足', async () => {
  const now = Date.now();
  const mock = createAccountSnapshotMock(new URLSearchParams('quota=ok'), now);
  const snapshot: AccountSnapshot = await (await mock.fetch('/api/accounts/snapshot')).json();
  const row = snapshot.rows.find(r => r.unifiedQuota.family === 'dsh')!;
  snapshot.rows = [row];
  const q = row.unifiedQuota;
  const base = q.windows[0];
  q.windows = [{ ...base, amount: 0 }, { ...base, key: 'USD', currency: 'USD', amount: 15 },
    { ...base, key: 'EUR', currency: 'EUR', amount: 3.25 }];
  const groups = buildBoard({ ...snapshotDisplay([row]), now, claude: [], agy: null, codex: null,
    codebuddy: null, dsh: accountLists(snapshot).dsh.list });
  const text = renderText(<QuotaBoard groups={groups} loading={false} updatedAt={now} now={now} card={() => ({})} onRefresh={() => {}} empty={null} footer={null} />);
  for (const amount of ['¥0.00', '$15.00', '3.25 EUR']) expect(text).toContain(amount);
  expect(text).not.toContain('余额不足');
  expect(accountDisplayMeta(row).summary).toEqual({ kind: 'money', text: '¥0.00 · $15.00 · 3.25 EUR', low: false });
  expect(accountDisplayMeta(row).quotaWindows).toEqual([]);
});

it.each(['claude', 'kiro', 'agy', 'codex', 'codebuddy', 'dsh', 'pi'] as const)('四处最终 DOM：%s', async family => {
  const now = Date.now();
  const mock = createAccountSnapshotMock(new URLSearchParams('quota=ok'), now);
  const snapshot: AccountSnapshot = await (await mock.fetch('/api/accounts/snapshot')).json();
  const row = snapshot.rows.find(r => r.unifiedQuota.family === family)!;
  snapshot.rows = [row];
  const q = row.unifiedQuota;
  const severity = family === 'agy' ? 'warning' : family === 'codex' ? 'normal' : 'critical';
  if (family === 'dsh') q.windows.forEach(w => { w.severity = 'critical'; });
  else if (family !== 'pi') q.windows = [{ kind: 'session', key: family === 'codebuddy' ? 'cb:model' : 'session',
    label: '5h', resetsAt: null, sampledAt: now, severity, rejected: family === 'claude', unavailableReason: null, usedPercent: 42 }];
  if (family === 'claude') q.windows.push({ ...q.windows[0], kind: 'weekly', key: 'weekly', label: '本周',
    usedPercent: 80, severity: 'normal', rejected: false });
  const lists = accountLists(snapshot);
  const display = snapshotDisplay(snapshot.rows);
  const groups = buildBoard({ ...display, now, claude: lists.claude.list, agy: lists.agy.list, codex: lists.codex.list,
    codebuddy: lists.codebuddy.list, dsh: lists.dsh.list });
  const detail = family === 'agy' ? <AgyCardBody a={lists.agy.list[0]} now={now} />
    : family === 'codex' ? <CodexCardBody a={lists.codex.list[0]} now={now} />
    : family === 'codebuddy' ? <CodeBuddyCardBody a={lists.codebuddy.list[0]} now={now} />
    : family === 'dsh' ? <DshCardBody a={lists.dsh.list[0]} now={now} />
    : family === 'pi' ? <PiCardBody a={lists.pi.list[0]} />
    : <ClaudeCardBody a={lists.claude.list[0]} quota={display.quotas[row.id]} balance={display.kiroBalances[row.id]} now={now} />;
  function SwitchRow() {
    const engines = useEngineAccountLists(snapshot);
    const quota = engines[family === 'kiro' ? 'kirocli' : family]?.quotas?.[row.id];
    return <AccountAvailRow label="测试" avail={accountAvail({ quota }, now)} />;
  }
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    act(() => root.render(<>
      <UsageMeter usageSnapshot={snapshotUsageForMeter(row, now)} running={false} load={async () => null} />
      <QuotaBoard groups={groups} loading={false} updatedAt={now} now={now} card={() => ({})} onRefresh={() => {}} empty={null} footer={null} />
      <CardQuota.Provider value={q}>{detail}</CardQuota.Provider>
      <SwitchRow />
    </>));
    if (family === 'pi' || family === 'dsh') {
      expect(host.querySelector('.cz-usage__btn,.cz-avail__win,.cz-acctq__line,[role=progressbar]')).toBeNull();
      if (family === 'dsh') {
        expect(host.querySelector('.cz-qb-pct[data-tone=danger]')?.textContent).toBe(host.querySelector('.cz-acctq-bal.is-critical .cz-acctq-bal__amt')?.textContent);
        expect(host.querySelector('.cz-acctq-bal.is-critical')).not.toBeNull();
      } else expect(host.querySelector('.cz-qb-row')).toBeNull();
      return;
    }
    expect(host.querySelector(`.cz-usage__btn.is-${severity}`)?.getAttribute('title')).toContain(family === 'claude' ? '80%' : '42%');
    if (family === 'claude') {
      expect(host.querySelector('.cz-avail')?.textContent).toContain('上游拒绝');
      expect(host.querySelector('.cz-qb-row[data-tone=danger] .cz-qb-pct[data-tone=ok]')?.textContent).toContain('20%');
    }
    const tone = { critical: 'danger', warning: 'warn', normal: 'ok' }[severity];
    expect(host.querySelector(`.cz-qb-pct[data-tone=${tone}]`)?.textContent).toContain('58%');
    expect(host.querySelector(`.cz-acctq__line.is-${severity} [role=progressbar]`)?.getAttribute('aria-valuenow')).toBe('58');
    const win = host.querySelector('.cz-avail__win');
    expect(win?.textContent).toContain('58%');
    expect(host.querySelector('.cz-avail')?.classList.contains('is-out')).toBe(severity === 'critical');
    expect(win?.classList.contains('is-out')).toBe(severity === 'critical');
    expect(win?.classList.contains('is-low')).toBe(severity === 'warning');
  } finally { act(() => root.unmount()); }
});

const credits: CodeBuddyCredits = {
  credits: 5226.09,
  total: 7117,
  used: 1890.91,
  at: Date.now(),
  today: -12.3,
  groups: [
    { kind: 'plan_base', name: '套餐基础积分', total: 500, used: 340.31, remain: 159.69 },
    { kind: 'plan_bonus', name: '套餐赠送积分', total: 0, used: 0, remain: 0 },
    { kind: 'benefit', name: '平台奖励积分', total: 6617, used: 1550.6, remain: 5066.4 },
  ],
};

describe('CodeBuddy 积分额度', () => {
  const credit = (key: string, label: string, usedPercent: number, resetsAt: number | null = null) => ({
    key: `cr:${key}`, label, kind: 'credit', usedPercent, resetsAt, severity: 'normal', rejected: false,
    sampledAt: credits.at, unavailableReason: null,
  } as const);
  const view = (data: CodeBuddyCredits, windows: UnifiedQuotaSnapshot['windows'], now?: number) => (
    <CardQuota.Provider value={{ family: 'codebuddy', sampledAt: data.at, windows, unavailableReason: null,
      detail: { kind: 'codebuddy', credits: data } }}><CodeBuddyQuotaView now={now} /></CardQuota.Provider>
  );

  it('CodeBuddyQuotaView 显示进度行、剩余与金额；两者都没有时显示暂无积分信息', () => {
    const t = renderText(view(credits, [credit('plan_base', '套餐', 42), credit('benefit', '奖励', 23)]), host => {
      expect(host.querySelector('.cz-acctq__pct')?.getAttribute('title')).toContain('340.31 / 500 ≈ ¥17.02');
    });
    expect(t).toContain('剩余58%');
    expect(t).toContain('套餐');
    expect(t).toContain('剩余 5,226.09 积分 ≈ ¥261.30');
    expect(renderText(<CodeBuddyQuotaView />)).toBe('暂无积分信息');
  });

  const NOW = new Date(2026, 11, 5, 10, 0, 0).getTime();
  const DAYMS = 86_400_000;
  const timed: CodeBuddyCredits = {
    ...credits,
    groups: [
      { kind: 'plan_base', name: '套餐基础积分', total: 500, used: 340.31, remain: 159.69, resetsAt: NOW + 26 * DAYMS },
      { kind: 'benefit', name: '平台奖励积分', total: 200, used: 60, remain: 140, expiresAt: NOW + 3 * DAYMS, expiringCredits: 100 },
      { kind: 'slice:TCACA_code_008', name: '今日切片额度', total: 50, used: 37.5, remain: 12.5, resetsAt: NOW + 14 * 3_600_000 },
    ],
  };

  it('重置 / 过期 / 今日切片：切片排最前并叫「今日」，奖励组显示「x天后过期」，远期重置显示日期', () => {
    const t = renderText(view(timed, [credit('slice:TCACA_code_008', '今日', 75, NOW + 14 * 3_600_000),
      credit('plan_base', '套餐', 68, NOW + 26 * DAYMS), credit('benefit', '奖励', 30)], NOW), host => {
      expect(host.querySelectorAll('.cz-acctq__pct')[2].getAttribute('title')).toContain('作废 100 积分');
    });
    expect(t).toContain('12/31重置');
    expect(t).toContain('3天后过期');
    expect(t).toContain('今日');
  });

  it('已有分组时总进度仅供摘要使用', () => {
    const text = renderText(view(timed, [credit('slice:TCACA_code_008', '今日', 75), credit('total', '积分', 27)]));
    expect(text).toContain('剩余25%');
    expect(text).not.toContain('剩余73%');
  });
});

describe('Kiro 月度窗口', () => {
  it('无正上限或用量非法时没有窗口，成功读取不等于有可用百分比', () => {
    for (const [used, limit] of [[0, 0], [1, 0], [0, -1], [-1, 10], [NaN, 10], [Infinity, 10], [1, Infinity], [1, NaN]]) {
      const info = { subscription: 'Pro', used, limit, resetsAt: null };
      // 无统一窗口时不从余额重算。
      expect(renderText(<KiroQuotaView state={{ status: 'ok', info }} />)).toBe('暂无额度信息');
    }
  });

  it('合法零用量、部分使用和超额保留计数，超额剩余为 0', () => {
    for (const [used, left] of [[0, 100], [2.5, 75], [10, 0], [12, 0]]) {
      const info = { subscription: 'Pro', used, limit: 10, resetsAt: null };
      const q: UnifiedQuotaSnapshot = { family: 'kiro', sampledAt: 1, unavailableReason: null, windows: [{
        key: 'month', label: '本月', kind: 'monthly', usedPercent: 100 - left, value: `${used} / 10`, severity: 'normal',
        rejected: false, sampledAt: 1, resetsAt: null, unavailableReason: null }] };
      expect(remainingOf(displayWindows(q)[0])).toBe(left);
      expect(renderText(<CardQuota.Provider value={q}><KiroQuotaView state={{ status: 'ok', info }} /></CardQuota.Provider>)).toContain(`已用${used} / 10`);
    }
  });
});

describe('剩余口径', () => {
  const w = (key: string, percent: number, resetsAt: number | null): QuotaWindow => ({ key, label: key, percent, severity: 'normal', resetsAt });
  it('remainingOf：剩余 = 100 - 已用', () => {
    expect(remainingOf(w('a', 6, null))).toBe(94);
    expect(remainingOf(w('a', 120, null))).toBe(0);
  });
  it('折叠时优先 42% rejected；allowed_warning 不按剩余重算', () => {
    const rejected = { ...w('a', 42, null), rejected: true };
    expect(windowTone(tightestWindow([w('b', 95, null), rejected], 0)!)).toBe('danger');
    expect(windowTone({ ...w('a', 42, null), severity: 'warning' })).toBe('warn');
  });
  it('tightestWindow 取剩余最少的窗口，剩余相同取先重置的', () => {
    expect(tightestWindow([], 0)).toBeNull();
    expect(tightestWindow([w('5h', 6, 100), w('7d', 82, 900)], 0)?.key).toBe('7d');
    expect(tightestWindow([w('a', 50, 900), w('b', 50, 100)], 0)?.key).toBe('b');
  });
});
