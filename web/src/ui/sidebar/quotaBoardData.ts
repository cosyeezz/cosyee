// 额度看板（账号弹层）的数据整理：把各服务商的账号换成统一的「看板行」，纯函数便于单测。
// 口径：剩余 = 100 - 已用；一行只看剩余最少的窗口；和组默认窗口不同时前置小标签（如「7d」）。
// 只收在管理账号里打开「在额度面板显示」（showInQuota）且没有停用的账号；没有额度数据的类型（API Key、Pi）不进看板。
import type { AccountEntry, AgyAccountEntry, CodeBuddyAccountEntry, CodexAccountEntry, DshAccountEntry } from '@cosyee/shared';
import type { BrandKind } from '../icons/BrandIcon';
import { fmtCountdown } from '../usage/format';
import {
  agyWindows, claudeWindows, codebuddyWindows, codexWindows, creditBriefWindow, dshBalanceLow, formatMoney, kiroWindow, remainingOf, tightestWindow,
  type KiroBalanceState, type QuotaState, type QuotaWindow,
} from './AccountQuota';
import { agyTitle, claudeKind, claudeUsable, codebuddyTitle, codexPlan, codexTitle, dshTitle, entryTitle, kiroIssue, planChip } from './accountParts';

export interface BoardRow {
  /** 悬浮详情卡的 key（c: / g: / x: / b: / d: + 账号 id） */
  key: string;
  name: string;
  plan?: string | null;
  /** 剩余百分比；null = 还在读 */
  left: number | null;
  /** 查询失败 / 没有额度信息 */
  fail?: boolean;
  /** 大数字位置换成金额（DeepSeek） */
  money?: string;
  /** 金额告急（DeepSeek 余额不足） */
  low?: boolean;
  /** 紧凑重置倒计时 */
  reset?: string;
  /** 最紧张的窗口和组默认窗口不同时的小标签 */
  win?: string;
  /** 异常标签（需要登录 / 已停用 …） */
  issue?: string | null;
  /** 新会话默认账号 */
  active?: boolean;
}

export interface BoardGroup {
  kind: BrandKind;
  title: string;
  /** 组默认窗口 / 单位，组标题右侧只写一次 */
  unit: string;
  rows: BoardRow[];
}

/** 窗口名统一成短写：5 小时 → 5h，本周 / 每周 → 7d */
export function shortWin(label: string): string {
  const t = label.replace(/\s+/g, '');
  if (t === '5h' || t === '5小时') return '5h';
  if (t === '本周' || t === '每周') return '7d';
  return label;
}

/** DeepSeek 余额低于这个数（元 / 美元）标红 */
export const DSH_LOW_AMOUNT = 5;

/** 窗口 → 行的额度部分 */
function fromWindow(w: QuotaWindow | null, unit: string, now: number): Pick<BoardRow, 'left' | 'fail' | 'reset' | 'win'> {
  if (!w) return { left: null, fail: true };
  const s = shortWin(w.label);
  return { left: remainingOf(w), reset: fmtCountdown(w.resetsAt, now) || undefined, ...(s !== unit ? { win: s } : {}) };
}

const shown = (a: { showInQuota?: boolean; disabled?: boolean }) => a.showInQuota !== false && !a.disabled;
/** 看板不写「额度用完」：红色 0% 已经说明 */
const issueOf = (s: string | null) => (s === '额度用完' ? null : s);

export interface BoardInput {
  claude: readonly AccountEntry[];
  quotas: Record<string, QuotaState>;
  kiroBalances: Record<string, KiroBalanceState>;
  agy: readonly AgyAccountEntry[] | null;
  codex: readonly CodexAccountEntry[] | null;
  codebuddy: readonly CodeBuddyAccountEntry[] | null;
  dsh: readonly DshAccountEntry[] | null;
  now: number;
}

/** 这个账号有没有额度数据可以进看板（管理账号里眼睛按钮据此置灰） */
export function hasQuotaData(kind: 'claude' | 'api' | 'kiro' | 'agy' | 'codex' | 'codebuddy' | 'dsh' | 'pi', a?: { authMode?: string | null; baseUrl?: string | null }): boolean {
  if (kind === 'api' || kind === 'pi') return false;
  if (kind === 'codex') return a?.authMode !== 'apiKey';
  if (kind === 'dsh') return !a?.baseUrl;
  return true;
}

export function buildBoard(i: BoardInput): BoardGroup[] {
  const { now } = i;
  const groups: BoardGroup[] = [];
  const byLeft = (a: BoardRow, b: BoardRow) => (a.left ?? 101) - (b.left ?? 101);

  const claudeRows = i.claude
    .filter((a) => claudeKind(a) === 'claude' && shown(a))
    .map((a): BoardRow => {
      const usable = claudeUsable(a, now);
      const q = i.quotas[a.id];
      const base = { key: `c:${a.id}`, name: entryTitle(a), plan: a.plan, active: a.active };
      if (!usable) return { ...base, left: null, fail: true, issue: a.loggedIn ? '登录过期' : '需要登录' };
      if (!q || q.status === 'loading') return { ...base, left: null };
      if (q.status !== 'ok') return { ...base, left: null, fail: true };
      return { ...base, ...fromWindow(tightestWindow(claudeWindows(q.info)), '5h', now) };
    });
  if (claudeRows.length) groups.push({ kind: 'claude', title: 'Claude 订阅', unit: '5h', rows: claudeRows.sort(byLeft) });

  const kiroRows = i.claude
    .filter((a) => claudeKind(a) === 'kiro' && shown(a))
    .map((a): BoardRow => {
      const b = i.kiroBalances[a.id];
      const plan = planChip(a.plan)?.toLowerCase() === 'kiro' ? null : a.plan;
      const base = { key: `c:${a.id}`, name: entryTitle(a), plan, active: a.active, issue: issueOf(kiroIssue(a)) };
      if (!a.loggedIn) return { ...base, left: null, fail: true, issue: '需要登录' };
      if (!b || b.status === 'loading') return { ...base, left: null };
      if (b.status !== 'ok') return { ...base, left: null, fail: true };
      return { ...base, ...fromWindow(kiroWindow(b.info), '本月', now) };
    });
  if (kiroRows.length) groups.push({ kind: 'kiro', title: 'Kiro', unit: '本月', rows: kiroRows.sort(byLeft) });

  const agyRows = (i.agy ?? []).filter(shown).map((a): BoardRow => {
    const base = { key: `g:${a.id}`, name: agyTitle(a), plan: a.plan };
    if (a.loggedIn === false) return { ...base, left: null, fail: true, issue: '需要登录' };
    if (!a.quota) return { ...base, left: null };
    const ws = agyWindows(a.quota);
    return { ...base, ...(ws.length ? fromWindow(tightestWindow(ws), '5h', now) : { left: null, fail: true }) };
  });
  if (agyRows.length) groups.push({ kind: 'agy', title: 'Antigravity', unit: '5h', rows: agyRows.sort(byLeft) });

  const codexRows = (i.codex ?? []).filter((a) => shown(a) && hasQuotaData('codex', a)).map((a): BoardRow => {
    const base = { key: `x:${a.id}`, name: codexTitle(a), plan: codexPlan(a) };
    if (a.loggedIn === false) return { ...base, left: null, fail: true, issue: '需要登录' };
    if (!a.quota) return { ...base, left: null };
    const ws = codexWindows(a.quota);
    return { ...base, ...(ws.length ? fromWindow(tightestWindow(ws), '5h', now) : { left: null, fail: true }) };
  });
  if (codexRows.length) groups.push({ kind: 'codex', title: 'Codex', unit: '5h', rows: codexRows.sort(byLeft) });

  const cbRows = (i.codebuddy ?? []).filter(shown).map((a): BoardRow => {
    const base = { key: `b:${a.id}`, name: codebuddyTitle(a), plan: a.plan };
    if (a.loggedIn === false) return { ...base, left: null, fail: true, issue: '需要登录' };
    const w = creditBriefWindow(a.credits) ?? tightestWindow(codebuddyWindows(a.quota ?? [], now));
    if (!w) return a.credits || a.quota ? { ...base, left: null, fail: true } : { ...base, left: null };
    // 积分总进度没有重置时间：取各积分类别里最早的重置时间
    const resets = (a.credits?.groups ?? []).map((g) => g.resetsAt ?? null).filter((t): t is number => t != null && t > now);
    const withReset = w.resetsAt == null && resets.length ? { ...w, resetsAt: Math.min(...resets) } : w;
    return { ...base, ...fromWindow(withReset, '积分', now) };
  });
  if (cbRows.length) groups.push({ kind: 'codebuddy', title: 'CodeBuddy', unit: '积分', rows: cbRows.sort(byLeft) });

  const dshRows = (i.dsh ?? []).filter((a) => shown(a) && hasQuotaData('dsh', a)).map((a): BoardRow => {
    const base = { key: `d:${a.id}`, name: dshTitle(a), plan: a.authMode === 'apiKey' ? 'API' : null };
    if (a.loggedIn === false) return { ...base, left: null, fail: true, issue: '需要登录' };
    const q = a.quota;
    if (!q) return { ...base, left: null };
    if (!q.wallets.length) return { ...base, left: null, fail: true };
    const w = q.wallets[0];
    const low = dshBalanceLow(q) || q.wallets.every((x) => x.total < DSH_LOW_AMOUNT);
    return { ...base, left: 100, money: formatMoney(w.total, w.currency), low, ...(low ? { issue: '余额不足' } : {}) };
  });
  if (dshRows.length) groups.push({ kind: 'dsh', title: 'DeepSeek', unit: '余额', rows: dshRows });

  return groups;
}

/** 「N 分钟前更新」用的时间：各家额度里最早的那次拉取；没有任何时间时为 null */
export function boardUpdatedAt(i: Pick<BoardInput, 'agy' | 'codebuddy' | 'dsh'> & { fetchedAt: number | null }): number | null {
  const ts: number[] = [];
  if (i.fetchedAt) ts.push(i.fetchedAt);
  for (const a of i.agy ?? []) if (a.quota?.at && shown(a)) ts.push(a.quota.at);
  for (const a of i.codebuddy ?? []) if (a.credits?.at && shown(a)) ts.push(a.credits.at);
  for (const a of i.dsh ?? []) if (a.quota?.fetchedAt && shown(a)) ts.push(a.quota.fetchedAt);
  return ts.length ? Math.min(...ts) : null;
}
