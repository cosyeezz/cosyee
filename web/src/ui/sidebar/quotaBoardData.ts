// 额度看板（账号弹层）的数据整理：把各服务商的账号换成统一的「看板行」，纯函数便于单测。
// 口径：剩余 = 100 - 已用。有百分比窗口的账号每个窗口一条（Claude / Codex：5h + 7d；Antigravity 只看 Gemini 组的 5h + 7d；
// Kiro 本月、CodeBuddy 积分各一条），row.left 取各条里剩余最少的，用来排序。
// 只收在管理账号里打开「在额度面板显示」（showInQuota）且没有停用的账号；没有额度数据的类型（API Key、Pi）不进看板。
import type { AccountEntry, AccountKey, AccountRow, AgyAccountEntry, CodeBuddyAccountEntry, CodexAccountEntry, DshAccountEntry } from '@cosyee/shared';
import { KIND_UI } from '../manage/kindUi';
import { dropExpiredQuotaWindows, familyOfKind, type AccountKind, worstQuotaSeverity, pickSessionAndWeekWindows, selectAgyBoardWindows, selectCodexBoardWindows, shortQuotaWindowLabel } from '@cosyee/shared';
import type { BrandKind } from '../icons/BrandIcon';
import { fmtCountdown } from '../usage/format';
import {
  displayWindows, meterInfo, formatMoney, remainingOf, tightestWindow, quotaDecision,
  type KiroBalanceState, type QuotaState, type QuotaWindow,
} from './AccountQuota';
import { agyTitle, claudeKind, claudeUsable, codebuddyTitle, codexPlan, codexTitle, dshTitle, entryTitle, kiroIssue, planChip } from './accountParts';

/** 看板行里的一条窗口 */
export interface BoardLine {
  severity: QuotaWindow['severity'];
  key: string;
  /** 短名：5h / 7d / 本月 / 积分 / 今日 */
  label: string;
  /** 剩余百分比 */
  left: number | null;
  /** 紧凑重置倒计时 */
  reset?: string;
}

export interface BoardRow {
  target?: AccountKey;
  fetchedAt?: number | null;
  source?: AccountRow;
  at?: number;
  /** 悬浮详情卡的 key（c: / g: / x: / b: / d: + 账号 id） */
  key: string;
  name: string;
  plan?: string | null;
  /** 剩余百分比；null = 还在读 */
  left: number | null;
  severity?: BoardLine['severity'];
  /** 查询失败 / 没有额度信息 */
  fail?: boolean;
  /** 已采样但没有可计算的额度窗口，不是失败或读取中。 */
  noWindow?: boolean;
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
export const shortWin = shortQuotaWindowLabel;

/** 窗口 → 行的额度部分；没有窗口算读取失败 */
function fromWindows(ws: QuotaWindow[], now: number, all: ReturnType<typeof displayWindows>): Pick<BoardRow, 'left' | 'fail' | 'lines' | 'severity' | 'issue'> {
  // 只画选中的窗口；未画出的有效窗口同样可能阻断账号或令余量未知。
  const live = dropExpiredQuotaWindows(all.filter(w => !w.unavailableReason), now);
  const { reason, incomplete } = quotaDecision(live);
  const status = reason ? { issue: reason, severity: 'critical' as const } : {};
  if (!ws.length) return { left: null, fail: true, ...status };
  const lines = ws.map((w): BoardLine => ({ key: w.key, severity: w.severity, label: shortWin(w.label), left: remainingOf(w), reset: windowReset(w, now) }));
  const lowest = incomplete ? null : quotaDecision(ws).lowest;
  const left = lowest ? remainingOf(lowest) : null;
  if (reason || left == null) return { left, lines, ...status };
  return { left, lines, severity: worstQuotaSeverity(live) };
}

/** 5h 在前、7d 在后，只留这两档（Claude 的模型专属周额度、Codex 其他时长的窗口不进看板） */
const sessionAndWeek = pickSessionAndWeekWindows<QuotaWindow>;

/** Antigravity 只看 Gemini 组；没有叫 Gemini 的组时取第一组 */
export const agyBoardWindows = selectAgyBoardWindows<QuotaWindow>;

/** Codex 只看第一个限额分组（通用额度） */
const codexBoardWindows = selectCodexBoardWindows<QuotaWindow>;

const shown = (a: { showInQuota?: boolean; disabled?: boolean }) => a.showInQuota !== false && !a.disabled;
/** 看板不写「额度用完」：红色 0% 已经说明 */
const issueOf = (s: string | null) => (s === '额度用完' ? null : s);

export function windowReset(w: QuotaWindow, now: number) {
  return w.resetsAt != null && w.resetsAt <= now ? '待确认' : fmtCountdown(w.resetsAt, now) || undefined;
}

export function loginIssue(row: AccountRow, now: number) {
  const login = row.login;
  if (login.status === 'unknown') return '登录状态未知';
  if (login.status === 'loggedOut') return '需要登录';
  if (login.status === 'invalid' || (login.expiresAt != null && login.expiresAt <= now)) return '登录已失效';
  return null;
}

export function quotaIssue(q: AccountRow['quota'] | Extract<AccountRow, { family: 'codebuddy' }>['credits']) {
  switch (q.status) {
    case 'expired': return '样本已过期';
    case 'failed': return q.value ? '刷新失败' : '查询失败';
    case 'resetPending': return '重置待确认';
    case 'unknown': return '额度未知';
    case 'unavailable': return '不可查询';
    default: return null;
  }
}

/** 仅索引展示数据；拿到旧样本不代表刷新成功，状态和时间始终读同一源行。 */
export function snapshotDisplay(rows?: readonly AccountRow[]) {
  const sources = new Map<string, AccountRow>();
  const quotas: Record<string, QuotaState> = Object.create(null);
  const kiroBalances: Record<string, KiroBalanceState> = Object.create(null);
  for (const row of rows ?? []) {
    sources.set(`${row.family}:${row.id}`, row);
    if (row.family !== 'claude') continue;
    const q = row.unifiedQuota;
    if (q.detail?.kind === 'kiro') kiroBalances[row.id] = { status: 'ok', info: q.detail.balance };
    else if (row.kiro) {
      if (row.quota.status === 'failed') kiroBalances[row.id] = { status: 'fail' };
    } else quotas[row.id] = q.sampledAt != null ? { status: 'ok', info: meterInfo(q) }
      : { status: row.quota.status === 'failed' ? 'fail' : 'none' };
  }
  return { sources, quotas, kiroBalances };
}

export interface BoardInput {
  sources?: ReadonlyMap<string, AccountRow>;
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
export function hasQuotaData(kind: AccountKind, a?: { authMode?: string | null; baseUrl?: string | null; kiro?: { vm?: true } }): boolean {
  switch (KIND_UI[kind].board) {
    case 'none': return false;
    case 'hostBalance': return !a?.kiro?.vm;
    case 'chatgpt': return a?.authMode === 'chatgpt';
    case 'directBalance': return !a?.baseUrl && (a?.authMode === 'account' || a?.authMode === 'apiKey');
    default: return true;
  }
}

export function buildBoard(i: BoardInput): BoardGroup[] {
  const { now } = i;
  const groups: BoardGroup[] = [];
  const snapshot = (family: string, id: string) => i.sources?.get(`${family}:${id}`)?.unifiedQuota;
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
      const u = snapshot('claude', a.id);
      const windows = u ? displayWindows(u) : [];
      return { ...base, ...fromWindows(sessionAndWeek(windows), now, windows) };
    });
  if (claudeRows.length) groups.push({ kind: 'claude', title: 'Claude 订阅', unit: '剩余', rows: claudeRows.sort(byLeft) });

  const kiroRows = i.claude
    .filter((a) => claudeKind(a) === 'kiro' && shown(a) && hasQuotaData('kiro', a))
    .map((a): BoardRow => {
      const b = i.kiroBalances[a.id];
      const plan = planChip(a.plan)?.toLowerCase() === 'kiro' ? null : a.plan;
      const base = { key: `c:${a.id}`, name: entryTitle(a), plan, active: a.active, issue: issueOf(kiroIssue(a)) };
      if (!a.loggedIn) return { ...base, left: null, fail: true, issue: '需要登录' };
      if (!b || b.status === 'loading') return { ...base, left: null };
      if (b.status !== 'ok') return { ...base, left: null, fail: true };
      const u = snapshot('claude', a.id);
      const windows = u ? displayWindows(u) : [];
      return windows.length ? { ...base, ...fromWindows(windows, now, windows) } : { ...base, left: null, noWindow: true };
    });
  if (kiroRows.length) groups.push({ kind: 'kiro', title: 'Kiro', unit: '剩余', rows: kiroRows.sort(byLeft) });

  const agyRows = (i.agy ?? []).filter(shown).map((a): BoardRow => {
    const base = { key: `g:${a.id}`, name: agyTitle(a), plan: a.plan };
    if (a.loggedIn === false) return { ...base, left: null, fail: true, issue: '需要登录' };
    const u = snapshot('agy', a.id);
    if (u?.sampledAt == null) return { ...base, left: null };
    const windows = displayWindows(u);
    return { ...base, ...fromWindows(agyBoardWindows(windows), now, windows) };
  });
  if (agyRows.length) groups.push({ kind: 'agy', title: 'Antigravity', unit: '剩余', rows: agyRows.sort(byLeft) });

  const codexRows = (i.codex ?? []).filter((a) => shown(a) && hasQuotaData('codex', a)).map((a): BoardRow => {
    const base = { key: `x:${a.id}`, name: codexTitle(a), plan: codexPlan(a) };
    if (a.loggedIn === false) return { ...base, left: null, fail: true, issue: '需要登录' };
    const u = snapshot('codex', a.id);
    if (u?.sampledAt == null) return { ...base, left: null };
    const windows = displayWindows(u);
    return { ...base, ...fromWindows(codexBoardWindows(windows), now, windows) };
  });
  if (codexRows.length) groups.push({ kind: 'codex', title: 'Codex', unit: '剩余', rows: codexRows.sort(byLeft) });

  const cbRows = (i.codebuddy ?? []).filter(shown).map((a): BoardRow => {
    const base = { key: `b:${a.id}`, name: codebuddyTitle(a), plan: a.plan };
    if (a.loggedIn === false) return { ...base, left: null, fail: true, issue: '需要登录' };
    const u = snapshot('codebuddy', a.id);
    if (!u) return { ...base, left: null };
    const credits = u.detail?.kind === 'codebuddy' ? u.detail.credits : undefined;
    const ws = displayWindows(u);
    const w = ws.find(w => w.key.startsWith('cr:') && w.label === '今日') ?? ws.find(w => w.key === 'cr:total')
      ?? tightestWindow(ws.filter(w => w.key.startsWith('cb:')));
    if (!w) return u.sampledAt != null ? { ...base, left: null, fail: true } : { ...base, left: null };
    // 积分总进度没有重置时间：取各积分类别里最早的重置时间
    const resets = w.key === 'cr:total' ? (credits?.groups ?? []).map(g => g.resetsAt).filter((t): t is number => t != null) : [];
    const withReset = resets.length ? { ...w, resetsAt: Math.min(...resets) } : w;
    return { ...base, ...fromWindows([withReset], now, ws) };
  });
  if (cbRows.length) groups.push({ kind: 'codebuddy', title: 'CodeBuddy', unit: '剩余', rows: cbRows.sort(byLeft) });

  const dshRows = (i.dsh ?? []).filter((a) => shown(a) && hasQuotaData('dsh', a)).map((a): BoardRow => {
    const base = { key: `d:${a.id}`, name: dshTitle(a), plan: a.authMode === 'apiKey' ? 'API' : null };
    if (a.loggedIn === false) return { ...base, left: null, fail: true, issue: '需要登录' };
    const u = snapshot('dsh', a.id);
    if (u?.sampledAt == null) return { ...base, left: null };
    const w = u.windows[0];
    if (!w?.currency || w.amount == null) return { ...base, left: null, fail: true };
    const low = u.windows.some(w => w.severity === 'critical');
    return { ...base, left: 100, money: formatMoney(w.amount, w.currency), low, ...(low ? { issue: '余额不足' } : {}) };
  });
  if (dshRows.length) groups.push({ kind: 'dsh', title: 'DeepSeek', unit: '余额', rows: dshRows });

  for (const group of groups) {
    const family = familyOfKind(group.kind);
    for (const row of group.rows) {
      const source = i.sources?.get(`${family}:${row.key.slice(2)}`);
      if (!source) continue;
      row.source = source;
      row.at = now;
      row.target = { family: source.family, id: source.id };
      const q = 'credits' in source && !row.lines?.[0]?.key.startsWith('cb:')
        ? source.credits : source.quota;
      // 登录检查与额度采样独立。未呈现数值的行不参与面板更新时间。
      row.fetchedAt = row.left != null || row.lines?.some(line => line.left != null) ? q.fetchedAt : null;
      const problem = loginIssue(source, now);
      const issue = quotaIssue(q);
      row.issue = problem && row.fetchedAt != null ? `${problem} · 上次有效值`
        : problem ?? (issue === '查询失败' ? null : issue ?? row.issue);
      if (!q.value || problem) row.fail = true;
    }
  }
  return groups;
}

/** 看板只统计实际展示的样本；不使用 checkedAt、组件挂载或刷新按钮的时间。 */
export function boardUpdatedAt(groups: readonly BoardGroup[]): number | null {
  let oldest: number | null = null;
  for (const g of groups) for (const row of g.rows) {
    if (row.fetchedAt != null && (oldest == null || row.fetchedAt < oldest)) oldest = row.fetchedAt;
  }
  return oldest;
}
