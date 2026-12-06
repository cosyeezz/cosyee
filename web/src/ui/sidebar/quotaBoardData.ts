// 额度看板（账号弹层）的数据整理：把各服务商的账号换成统一的「看板行」，纯函数便于单测。
// 口径：剩余 = 100 - 已用。有百分比窗口的账号每个窗口一条（Claude / Codex：5h + 7d；Antigravity 只看 Gemini 组的 5h + 7d；
// Kiro 本月、CodeBuddy 积分各一条），row.left 取各条里剩余最少的，用来排序。
// 只收在管理账号里打开「在额度面板显示」（showInQuota）且没有停用的账号；没有额度数据的类型（API Key、Pi）不进看板。
import type { AccountEntry, AgyAccountEntry, CodeBuddyAccountEntry, CodexAccountEntry, DshAccountEntry } from '@cosyee/shared';
import type { BrandKind } from '../icons/BrandIcon';
import { fmtCountdown } from '../usage/format';
import {
  agyWindows, claudeWindows, codebuddyWindows, codexWindows, creditBriefWindow, dshBalanceLow, formatMoney, kiroWindow, remainingOf, tightestWindow,
  type KiroBalanceState, type QuotaState, type QuotaWindow,
} from './AccountQuota';
import { agyTitle, claudeKind, claudeUsable, codebuddyTitle, codexPlan, codexTitle, dshTitle, entryTitle, kiroIssue, planChip } from './accountParts';

/** 看板行里的一条窗口 */
export interface BoardLine {
  key: string;
  /** 短名：5h / 7d / 本月 / 积分 / 今日 */
  label: string;
  /** 剩余百分比 */
  left: number;
  /** 紧凑重置倒计时 */
  reset?: string;
}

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
  /** 各窗口；有数据时按这个画，没有（读取中 / 失败 / 金额）时按 left / money 画 */
  lines?: BoardLine[];
  /** 异常标签（需要登录 / 已停用 …） */
  issue?: string | null;
  /** 新会话默认账号 */
  active?: boolean;
}

export interface BoardGroup {
  kind: BrandKind;
  title: string;
  /** 口径，组标题右侧只写一次：剩余 / 余额 */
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

/** 窗口 → 行的额度部分；没有窗口算读取失败 */
function fromWindows(ws: QuotaWindow[], now: number): Pick<BoardRow, 'left' | 'fail' | 'lines'> {
  if (!ws.length) return { left: null, fail: true };
  const lines = ws.map((w): BoardLine => ({ key: w.key, label: shortWin(w.label), left: remainingOf(w), reset: fmtCountdown(w.resetsAt, now) || undefined }));
  return { left: Math.min(...lines.map((l) => l.left)), lines };
}

/** 5h 在前、7d 在后，只留这两档（Claude 的模型专属周额度、Codex 其他时长的窗口不进看板） */
function sessionAndWeek(ws: QuotaWindow[]): QuotaWindow[] {
  const pick = (s: string) => ws.find((w) => shortWin(w.label) === s);
  return [pick('5h'), pick('7d')].filter((w): w is QuotaWindow => !!w);
}

/** Antigravity 只看 Gemini 组；没有叫 Gemini 的组时取第一组 */
export function agyBoardWindows(ws: QuotaWindow[]): QuotaWindow[] {
  const group = ws.find((w) => /gemini/i.test(w.group ?? ''))?.group ?? ws[0]?.group;
  return sessionAndWeek(ws.filter((w) => w.group === group));
}

/** Codex 只看第一个限额分组（通用额度） */
function codexBoardWindows(ws: QuotaWindow[]): QuotaWindow[] {
  return sessionAndWeek(ws.filter((w) => w.group === ws[0]?.group));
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
      return { ...base, ...fromWindows(sessionAndWeek(claudeWindows(q.info)), now) };
    });
  if (claudeRows.length) groups.push({ kind: 'claude', title: 'Claude 订阅', unit: '剩余', rows: claudeRows.sort(byLeft) });

  const kiroRows = i.claude
    .filter((a) => claudeKind(a) === 'kiro' && shown(a))
    .map((a): BoardRow => {
      const b = i.kiroBalances[a.id];
      const plan = planChip(a.plan)?.toLowerCase() === 'kiro' ? null : a.plan;
      const base = { key: `c:${a.id}`, name: entryTitle(a), plan, active: a.active, issue: issueOf(kiroIssue(a)) };
      if (!a.loggedIn) return { ...base, left: null, fail: true, issue: '需要登录' };
      if (!b || b.status === 'loading') return { ...base, left: null };
      if (b.status !== 'ok') return { ...base, left: null, fail: true };
      return { ...base, ...fromWindows([kiroWindow(b.info)], now) };
    });
  if (kiroRows.length) groups.push({ kind: 'kiro', title: 'Kiro', unit: '剩余', rows: kiroRows.sort(byLeft) });

  const agyRows = (i.agy ?? []).filter(shown).map((a): BoardRow => {
    const base = { key: `g:${a.id}`, name: agyTitle(a), plan: a.plan };
    if (a.loggedIn === false) return { ...base, left: null, fail: true, issue: '需要登录' };
    if (!a.quota) return { ...base, left: null };
    return { ...base, ...fromWindows(agyBoardWindows(agyWindows(a.quota)), now) };
  });
  if (agyRows.length) groups.push({ kind: 'agy', title: 'Antigravity', unit: '剩余', rows: agyRows.sort(byLeft) });

  const codexRows = (i.codex ?? []).filter((a) => shown(a) && hasQuotaData('codex', a)).map((a): BoardRow => {
    const base = { key: `x:${a.id}`, name: codexTitle(a), plan: codexPlan(a) };
    if (a.loggedIn === false) return { ...base, left: null, fail: true, issue: '需要登录' };
    if (!a.quota) return { ...base, left: null };
    return { ...base, ...fromWindows(codexBoardWindows(codexWindows(a.quota)), now) };
  });
  if (codexRows.length) groups.push({ kind: 'codex', title: 'Codex', unit: '剩余', rows: codexRows.sort(byLeft) });

  const cbRows = (i.codebuddy ?? []).filter(shown).map((a): BoardRow => {
    const base = { key: `b:${a.id}`, name: codebuddyTitle(a), plan: a.plan };
    if (a.loggedIn === false) return { ...base, left: null, fail: true, issue: '需要登录' };
    const w = creditBriefWindow(a.credits) ?? tightestWindow(codebuddyWindows(a.quota ?? [], now));
    if (!w) return a.credits || a.quota ? { ...base, left: null, fail: true } : { ...base, left: null };
    // 积分总进度没有重置时间：取各积分类别里最早的重置时间
    const resets = (a.credits?.groups ?? []).map((g) => g.resetsAt ?? null).filter((t): t is number => t != null && t > now);
    const withReset = w.resetsAt == null && resets.length ? { ...w, resetsAt: Math.min(...resets) } : w;
    return { ...base, ...fromWindows([withReset], now) };
  });
  if (cbRows.length) groups.push({ kind: 'codebuddy', title: 'CodeBuddy', unit: '剩余', rows: cbRows.sort(byLeft) });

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
