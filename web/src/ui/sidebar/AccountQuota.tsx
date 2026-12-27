// 账号的额度显示。所有额度先换成统一的「窗口」（名称、百分比、颜色、重置时间），再按两种样式画：
// - QuotaBrief：账号弹层里每个账号一行「5h ━━━ 94% 2小时14分后」，只显示最先重置的那个窗口，全部额度在悬浮详情卡（AccountCard）里；
// - QuotaLines：管理面板卡片里的全部窗口，一条一行「5h ━━━ 剩余 29% 2小时30分后重置」（进度条也按剩余），Antigravity 按模型组分段。
// 名称统一：Claude 的会话窗口和 Antigravity 的 5 小时窗口都叫「5h」，周额度叫「本周」，Kiro 的月度额度叫「本月」。
// 颜色阈值沿用输入框里的额度面板（severity：normal / warning / critical → 主题色 / 警告色 / 危险色）。
// 进度条第一次出现时从 0 长到目标值（transform: scaleX + @starting-style），数据刷新时从当前值平滑过渡，减少动态效果时不动。
import { createContext, useContext, type CSSProperties, type ReactNode } from 'react';
import type { UnifiedQuotaSnapshot } from '@cosyee/shared';

/** 旧管理弹窗仍按分族传参；菜单卡片由源行提供同一份统一快照。 */
export const CardQuota = createContext<UnifiedQuotaSnapshot | undefined>(undefined);

export function displayWindows(q: UnifiedQuotaSnapshot) {
  return q.windows.flatMap(w => {
    if (w.kind === 'balance' || (w.usedPercent == null && w.unavailableReason)) return [];
    return [{ ...w, percent: Number.isFinite(w.usedPercent) ? w.usedPercent : null }];
  });
}

const meterTitles: Partial<Record<UnifiedQuotaSnapshot['family'], 'standard' | 'model'>> = {
  claude: 'standard', codex: 'model', agy: 'model',
};

export function meterInfo(q: UnifiedQuotaSnapshot): UsageInfo {
  return { at: q.sampledAt ?? 0, limits: q.windows.flatMap(w => {
    if (w.usedPercent == null || !Number.isFinite(w.usedPercent) || w.unavailableReason) return [];
    const kind = meterTitles[q.family] === 'standard' && (w.kind === 'session' || w.kind === 'weekly') ? w.kind : 'scoped';
    return [{ kind, percent: w.usedPercent, ...(w.rejected && { rejected: true }), severity: w.severity, resetsAt: w.resetsAt,
      ...(kind === 'scoped' ? { model: w.group ? `${w.group} · ${w.label}` : w.label } : {}),
      ...(w.allowance !== undefined ? { allowance: w.allowance } : {}), ...(w.shares ? { shares: w.shares } : {}) }];
  }) };
}
import type { AgyQuota, CodeBuddyCredits, CodeBuddyQuotaObserved, CodexQuota, DshAccountEntry, DshQuota, DshWallet, KiroBalance, UsageInfo, UsageSeverity } from '@cosyee/shared';
import { isQuotaWindowExpired, clampQuotaPercent, classifyAgyWindow, CODEBUDDY_CNY_PER_CREDIT, codexWindowLabel, quotaSeverity } from '@cosyee/shared';
import { formatCredits, formatCreditsDelta } from '../checkin/credits';
import { limitShortTitle, resetShort } from '../usage/format';
import { formatAbsoluteTime, formatRelativeTime } from './formatTime';

/** loading：还没有结果；ok：info 有数据；none：服务端没有额度信息；fail：读取失败 */
export type QuotaState = { status: 'loading' } | { status: 'ok'; info: UsageInfo } | { status: 'none' } | { status: 'fail' };

/** Kiro 额度状态 */
export type KiroBalanceState = { status: 'loading' } | { status: 'ok'; info: KiroBalance } | { status: 'fail' };

/** 一个额度窗口 */
export interface QuotaWindow {
  key: string;
  /** 进度条左边的短名：5h / 本周 / 本月 / 模型名 */
  label: string;
  percent: number | null;
  severity: UsageSeverity;
  rejected?: boolean;
  resetsAt: number | null;
  /** Antigravity 的模型组名（Gemini / Claude · GPT） */
  group?: string;
  /** 右侧显示的值，默认「N%」（Kiro 显示「已用 / 总额度」） */
  value?: string;
  /** 百分比 / 进度条的悬浮说明（如积分的已用、剩余与折合金额） */
  tip?: string;
  /** 代替默认「x 后重置」的重置列文字（如「12/31 重置」「27天后过期」） */
  resetText?: string;
}

/** Claude 订阅的各条限制 */
export function claudeWindows(info: UsageInfo): QuotaWindow[] {
  if (!Array.isArray(info.limits)) return [];
  return info.limits.map((l, i) => ({
    key: `${l.kind}:${l.model ?? ''}:${i}`,
    label: l.kind === 'session' ? '5h' : limitShortTitle(l),
    percent: Number.isFinite(l.percent) ? l.percent : null,
    ...(l.rejected && { rejected: true }),
    severity: quotaSeverity(l.percent, l.severity),
    resetsAt: l.resetsAt,
  }));
}

/** Antigravity 各模型组的各窗口 */
export function agyWindows(q: AgyQuota): QuotaWindow[] {
  return (q.groups ?? []).flatMap((g) =>
    g.buckets.map((b) => ({
      key: `${g.name}:${b.window}`,
      label: classifyAgyWindow(b.window).label,
      percent: b.percent,
      severity: quotaSeverity(b.percent, b.severity),
      resetsAt: b.resetsAt,
      group: g.name,
    })),
  );
}

/**
 * CodeBuddy 委派时从用量帧里观测到的各计费模型额度（CodeBuddy 没有查询额度的接口）。
 * 已过重置时间的观测值不再可信，直接去掉。
 */
export function codebuddyWindows(q: readonly CodeBuddyQuotaObserved[], now = Date.now()): QuotaWindow[] {
  return q
    .filter((x) => x.resetAt === null || x.resetAt > now)
    .map((x) => ({
      key: `cb:${x.model}`,
      label: x.model,
      percent: x.percent,
      severity: quotaSeverity(x.percent),
      resetsAt: x.resetAt,
    }));
}

/** 积分类别的短名，和其他账号的「5h / 本周」一样放进名称列 */
const CREDIT_LABEL: Record<string, string> = { plan_base: '套餐', plan_bonus: '赠送', benefit: '奖励', addon: '加购' };
function creditGroupLabel(name: string, kind: string): string {
  return CREDIT_LABEL[kind] ?? (name.replace(/积分/g, '').trim().slice(0, 2) || kind);
}

const cny = (credits: number) => `¥${(credits * CODEBUDDY_CNY_PER_CREDIT).toFixed(2)}`;
const PRICE_NOTE = '按加购价 ¥50 / 1000 积分折算';

/** WorkBuddy 积分：每个 total>0 的积分类别一个窗口 */
export function creditWindows(c: CodeBuddyCredits | undefined, now = Date.now()): QuotaWindow[] {
  const ws = (c?.groups ?? [])
    .filter((g) => g.total > 0)
    .map((g) => {
      const percent = clampQuotaPercent((g.used / g.total) * 100);
      const slice = isSliceGroup(g);
      return {
        key: `cr:${g.kind || g.name}`,
        label: slice ? '今日' : creditGroupLabel(g.name, g.kind),
        percent,
        severity: quotaSeverity(percent),
        resetsAt: g.resetsAt ?? null,
        ...creditText(g, now),
      };
    });
  // 今日切片放最前
  return [...ws.filter((w) => w.label === '今日'), ...ws.filter((w) => w.label !== '今日')];
}

function creditText(g: NonNullable<CodeBuddyCredits['groups']>[number], now: number) {
  const slice = isSliceGroup(g);
  const expiry = g.expiresAt && g.expiresAt > now ? expiryText(g.expiresAt, now) : null;
  const farReset = g.resetsAt && g.resetsAt - now > 2 * DAY ? `${shortDate(g.resetsAt)}重置` : undefined;
  return {
        resetText: expiry ?? farReset,
        tip: `${slice ? '今日切片额度' : g.name}：已用 ${formatCredits(g.used)} / ${formatCredits(g.total)} ≈ ${cny(g.used)}，剩余 ${formatCredits(g.remain)} ≈ ${cny(g.remain)}（${PRICE_NOTE}）${
          g.resetsAt ? `；${formatAbsoluteTime(g.resetsAt)} 重置` : ''
        }${g.expiresAt && g.expiresAt > now ? `；最早 ${formatAbsoluteTime(g.expiresAt)} 过期，届时作废 ${formatCredits(g.expiringCredits ?? 0)} 积分` : ''}`,
  };
}

const DAY = 86_400_000;
const isSliceGroup = (g: { kind: string }) => g.kind.startsWith('slice');
const shortDate = (ts: number) => {
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
};

/** 重置列的「27天后过期」；不到 1 天写小时 / 分钟（过期的积分数放在悬浮说明里） */
function expiryText(expiresAt: number, now: number): string {
  const diff = expiresAt - now;
  const rel =
    diff >= DAY ? `${Math.floor(diff / DAY)}天后` : diff >= 3_600_000 ? `${Math.floor(diff / 3_600_000)}小时后` : `${Math.max(1, Math.ceil(diff / 60_000))}分钟后`;
  return `${rel}过期`;
}

/** 弹层一行用的积分总进度；没有总量（接口没给分组）时为 null */
export function creditBriefWindow(c: CodeBuddyCredits | undefined): QuotaWindow | null {
  const slice = (c?.groups ?? []).find((g) => isSliceGroup(g) && g.total > 0);
  if (slice) {
    const percent = clampQuotaPercent((slice.used / slice.total) * 100);
    return {
      key: 'cr:today',
      label: '今日',
      percent,
      severity: quotaSeverity(percent),
      resetsAt: slice.resetsAt ?? null,
      tip: `今日切片额度已用 ${formatCredits(slice.used)} / ${formatCredits(slice.total)} ≈ ${cny(slice.used)}，剩余 ${formatCredits(slice.remain)}（${PRICE_NOTE}）`,
    };
  }
  if (!c || !c.total || c.total <= 0) return null;
  const used = c.used ?? 0;
  const percent = clampQuotaPercent((used / c.total) * 100);
  return {
    key: 'cr:total',
    label: '积分',
    percent,
    severity: quotaSeverity(percent),
    resetsAt: null,
    tip: `积分已用 ${formatCredits(used)} / ${formatCredits(c.total)} ≈ ${cny(used)}，剩余 ${formatCredits(c.credits)} ≈ ${cny(c.credits)}（${PRICE_NOTE}）`,
  };
}

/** Codex 各限额分组的 primary / secondary 窗口 */
export function codexWindows(q: CodexQuota): QuotaWindow[] {
  const groups = q.groups ?? [];
  const multi = groups.length > 1;
  return groups.flatMap((g) => {
    const rawGroup = g.limitName?.trim() || g.limitId;
    const group = multi || (g.limitName && g.limitName.trim().toLowerCase() !== 'codex') ? rawGroup : undefined;
    const out: QuotaWindow[] = [];
    if (g.primary) {
      const p = clampQuotaPercent(g.primary.usedPercent);
      out.push({
        key: `${g.limitId}:primary`,
        label: codexWindowLabel(g.primary.windowMins, 'primary'),
        percent: p,
        severity: quotaSeverity(p),
        resetsAt: g.primary.resetsAt,
        group,
      });
    }
    if (g.secondary) {
      const p = clampQuotaPercent(g.secondary.usedPercent);
      out.push({
        key: `${g.limitId}:secondary`,
        label: codexWindowLabel(g.secondary.windowMins, 'secondary'),
        percent: p,
        severity: quotaSeverity(p),
        resetsAt: g.secondary.resetsAt,
        group,
      });
    }
    return out;
  });
}

const fmtNum = (n: number) => (Number.isInteger(n) ? String(n) : String(Number(n.toFixed(1))));

/** 成功读取余额不代表有可计算的月度窗口，尤其是 limit = 0。 */
export function kiroWindows(info: KiroBalance): QuotaWindow[] {
  return Number.isFinite(info.used) && info.used >= 0 && Number.isFinite(info.limit) && info.limit > 0
    ? [kiroWindow(info)] : [];
}

/** 将已确认有窗口的 Kiro 月度额度转换为单条进度。 */
export function kiroWindow(info: KiroBalance): QuotaWindow {
  const percent = clampQuotaPercent((info.used / info.limit) * 100);
  return {
    key: 'kiro',
    label: '本月',
    percent,
    severity: quotaSeverity(percent),
    resetsAt: info.resetsAt,
    value: `${fmtNum(info.used)} / ${fmtNum(info.limit)}`,
  };
}

/** 剩余百分比（窗口里存的都是已用百分比） */
export type KnownWindow = QuotaWindow & { percent: number };
export const knownWindow = (w: QuotaWindow): w is KnownWindow => Number.isFinite(w.percent);
export function remainingOf(w: KnownWindow): number;
export function remainingOf(w: QuotaWindow): number | null;
export function remainingOf(w: QuotaWindow) {
  return knownWindow(w) ? Math.max(0, Math.min(100, 100 - w.percent)) : null;
}

/** 额度看板的颜色档：复用共享严重度（已用 ≥90% / 剩余 ≤10% 为 danger，已用 ≥75% / 剩余 ≤25% 为 warn） */
export function windowTone(w: QuotaWindow) {
  return blockedBy(w) || w.severity === 'critical' ? 'danger' : w.severity === 'warning' ? 'warn' : 'ok';
}

function blockedBy(w: QuotaWindow) {
  if (w.rejected) return '上游拒绝';
  return knownWindow(w) && Math.round(remainingOf(w)) === 0 ? '已用尽' : null;
}

/** 明确阻断优先于缺值。缺值时仍可指出阻断窗口，但不能推算账号余量。 */
export function quotaDecision(ws: readonly QuotaWindow[], now: number) {
  return decideLiveWindows(liveQuotaWindows(ws, now));
}

export function liveQuotaWindows(ws: readonly QuotaWindow[], now: number) {
  return ws.filter(w => !('unavailableReason' in w && w.unavailableReason) && !isQuotaWindowExpired(w.resetsAt, now));
}

/** 同一行另选展示子集时复用已过滤的窗口。 */
export function decideLiveWindows(live: QuotaWindow[], selected?: readonly QuotaWindow[]) {
  let lowest: KnownWindow | null = null;
  let tightest: KnownWindow | null = null;
  let blocked: QuotaWindow | null = null;
  let incomplete = false;
  let until = 0;
  for (const w of live) {
    if (blockedBy(w)) {
      until = Math.max(until, w.resetsAt ?? Infinity);
      if (!blocked || (w.rejected && !blocked.rejected) ||
        (!!w.rejected === !!blocked.rejected && tighter(w, blocked))) blocked = w;
    }
    if (!knownWindow(w)) incomplete = true;
    else {
      if (!tightest || tighter(w, tightest)) tightest = w;
      // 换号按显示值取首个瓶颈；看板只按选中窗口的原始余量排序。
      if (selected ? selected.some(s => s.key === w.key) && (!lowest || tighter(w, lowest))
        : !lowest || Math.round(remainingOf(w)) < Math.round(remainingOf(lowest))) lowest = w;
    }
  }
  if (incomplete) lowest = null;
  return {
    live, lowest, incomplete, tight: blocked ?? (incomplete ? null : tightest), reason: blocked && blockedBy(blocked),
    until: blocked && Number.isFinite(until) ? until : null,
  };
}

function tighter(w: QuotaWindow, other: QuotaWindow) {
  return (w.percent ?? -1) > (other.percent ?? -1) ||
    (w.percent === other.percent && (w.resetsAt ?? Infinity) < (other.resetsAt ?? Infinity));
}

export function tightestWindow(ws: QuotaWindow[], now: number) {
  return quotaDecision(ws, now).tight;
}

// 到点不代表额度已恢复。逐窗口判断，其他窗口仍展示原本的倒计时。
function windowTime(w: QuotaWindow, now = Date.now()) {
  if (w.resetsAt != null && w.resetsAt <= now) return '重置待确认';
  return w.resetText ?? resetShort(w.resetsAt, now);
}

function Bar({ percent, label, text }: { percent: number; label: string; text?: string }) {
  const p = Math.max(0, Math.min(100, percent));
  return (
    <span
      className="cz-acctq__track"
      role="progressbar"
      aria-label={label}
      aria-valuenow={p}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuetext={text}
    >
      <span className="cz-acctq__fill" style={{ '--p': p / 100 } as CSSProperties} />
    </span>
  );
}

/** 一条窗口：进度条和数字都按剩余显示（和额度看板同一口径），数字前写明「剩余」；Kiro 这类给了用量值的写「已用 x / y」 */
function Line({ w, now }: { w: QuotaWindow; now?: number }) {
  const reset = windowTime(w, now);
  const left = remainingOf(w);
  if (left === null) return <span className="cz-acctq__line">
    <span className="cz-acctq__name">{w.label}</span><span />
    <span className="cz-acctq__pct">未知</span><span className="cz-acctq__reset">{reset}</span>
  </span>;
  return (
    <span className={`cz-acctq__line is-${w.severity}${w.value ? ' is-value' : ''}`}>
      <span className="cz-acctq__name" title={w.label}>{w.label}</span>
      <Bar percent={left} label={`${w.group ? `${w.group} ` : ''}${w.label}剩余`} />
      <span className="cz-acctq__pct" title={w.tip}>
        <small className="cz-acctq__cap">{w.value ? '已用' : '剩余'}</small>
        {w.value ?? `${left}%`}
      </span>
      <span className="cz-acctq__reset" title={reset || undefined}>
        <span className="cz-acctq__dot"> · </span>
        {reset}
      </span>
    </span>
  );
}

/** 管理面板卡片里的全部窗口，一条一行；有模型组时按组加小标题 */
export function QuotaLines({ windows, now, footer }: { windows: QuotaWindow[]; now?: number; footer?: ReactNode }) {
  const out: ReactNode[] = [];
  let group: string | undefined;
  for (const w of windows) {
    if (w.group && w.group !== group) out.push(<span key={`g:${w.group}`} className="cz-acctq__grp-name">{w.group}</span>);
    group = w.group;
    out.push(<Line key={w.key} w={w} now={now} />);
  }
  return (
    <span className="cz-acctq-lines">
      {out}
      {footer}
    </span>
  );
}

function LinesSkeleton() {
  return (
    <span className="cz-acctq-lines cz-acctq-lines--loading" aria-hidden="true" data-testid="quota-skeleton">
      <span className="cz-acctq__skel" />
      <span className="cz-acctq__skel" />
    </span>
  );
}

/** Claude 订阅账号的全部额度（管理面板） */
export function AccountQuota({ state, now }: { state: QuotaState; now?: number }) {
  const unified = useContext(CardQuota);
  if (state.status === 'loading') return <LinesSkeleton />;
  if (state.status !== 'ok') {
    return <span className="cz-acctq__hint">{state.status === 'fail' ? '额度读取失败' : '暂无额度信息'}</span>;
  }
  return <QuotaLines windows={unified ? displayWindows(unified) : claudeWindows(state.info)} now={now} />;
}

/** Antigravity 账号的全部额度（管理面板 / 悬浮卡）；showUpdated 为真时在底部显示「x 分钟前更新」 */
export function AgyQuotaView({ quota, now, showUpdated }: { quota: AgyQuota; now?: number; showUpdated?: boolean }) {
  const unified = useContext(CardQuota);
  const updated = showUpdated && quota.at > 0 ? formatRelativeTime(quota.at, now) : null;
  const footer = updated ? (
    <span className="cz-acctq__updated" title={`更新于 ${formatAbsoluteTime(quota.at)}`}>
      {updated === '刚刚' ? '刚刚更新' : `${updated}更新`}
    </span>
  ) : null;
  return <QuotaLines windows={unified ? displayWindows(unified) : agyWindows(quota)} now={now} footer={footer} />;
}

/** Codex 账号的全部额度（管理面板 / 悬浮卡） */
export function CodexQuotaView({ quota, now }: { quota: CodexQuota; now?: number }) {
  const unified = useContext(CardQuota);
  const ws = unified ? displayWindows(unified) : codexWindows(quota);
  if (!ws.length) return <span className="cz-acctq__hint">暂无额度信息</span>;
  return <QuotaLines windows={ws} now={now} />;
}

/**
 * CodeBuddy 账号的额度（管理面板 / 悬浮卡），和其他账号同一套 QuotaLines：
 * - 积分接口数据（credits）：每个积分类别一行「套餐 ━━━ 70% 12/31重置」，已用 / 剩余 / 折合金额在悬浮说明里；
 * - 委派时观测到的各计费模型百分比（quota）接在积分行之后；
 * - 底部一行「剩余 x 积分 ≈ ¥y · x 分钟前更新」；两者都没有时显示「暂无积分信息」。
 */
export function CodeBuddyQuotaView({ quota, credits, now }: { quota: readonly CodeBuddyQuotaObserved[] | undefined; credits?: CodeBuddyCredits; now?: number }) {
  const unified = useContext(CardQuota);
  if (unified) credits = unified.detail && 'credits' in unified.detail ? unified.detail.credits : undefined;
  const ws = unified ? displayWindows(unified).filter(w => w.key !== 'cr:total' || !credits?.groups?.length)
    .map(w => {
      const group = credits?.groups?.find(g => `cr:${g.kind || g.name}` === w.key);
      return group ? { ...w, ...creditText(group, now ?? Date.now()) } : w;
    }) : [...creditWindows(credits, now), ...codebuddyWindows(quota ?? [], -Infinity)];
  if (!ws.length && !credits) return <span className="cz-acctq__hint">暂无积分信息</span>;
  const observedAt = Math.max(0, ...(unified ? unified.windows.filter(w => w.key.startsWith('cb:')).map(w => w.sampledAt ?? 0) : (quota ?? []).map(x => x.at)));
  const at = credits?.at || observedAt;
  const ago = at > 0 ? formatRelativeTime(at, now) : null;
  const agoText = ago ? (ago === '刚刚' ? '刚刚更新' : `${ago}更新`) : '';
  const used = credits?.used ?? 0;
  const footer = (
    <span
      className="cz-acctq__updated"
      title={[
        credits &&
          `${credits.planName ? `${credits.planName} · ` : ''}剩余 ${formatCredits(credits.credits)} 积分 ≈ ${cny(credits.credits)}${credits.total ? `；已用 ${formatCredits(used)} ≈ ${cny(used)}` : ''}（${PRICE_NOTE}）`,
        credits && formatCreditsDelta(credits.today) && `今日 ${formatCreditsDelta(credits.today)}`,
        at > 0 && `更新于 ${formatAbsoluteTime(at)}`,
        observedAt > 0 && '模型百分比为委派时观测值',
      ].filter(Boolean).join('；')}
    >
      {credits ? `剩余 ${formatCredits(credits.credits)} 积分 ≈ ${cny(credits.credits)}${agoText ? ` · ${agoText}` : ''}` : agoText || '观测值'}
    </span>
  );
  return <QuotaLines windows={ws} now={now} footer={footer} />;
}

const CURRENCY_SIGN: Record<string, string> = { CNY: '¥', USD: '$' };

/** 金额：¥12.34 / $0.50；未知币种写成「12.34 XXX」 */
export function formatMoney(amount: number, currency: string): string {
  const sign = CURRENCY_SIGN[(currency ?? 'usd').toUpperCase()];
  const n = amount.toFixed(2);
  return sign ? `${amount < 0 ? '-' : ''}${sign}${Math.abs(amount).toFixed(2)}` : `${n} ${currency}`;
}

/** DeepSeek 余额是否告急：接口说不可用，或所有钱包都花光了 */
export function dshBalanceLow(q: DshQuota): boolean {
  return q.available === false || (q.wallets.length > 0 && q.wallets.every((w) => w.total <= 0));
}

const walletDetail = (w: DshWallet): string =>
  [
    w.toppedUp !== null ? `充值 ${formatMoney(w.toppedUp, w.currency)}` : null,
    w.granted !== null && w.granted > 0 ? `赠送 ${formatMoney(w.granted, w.currency)}` : null,
  ].filter(Boolean).join(' · ');

/**
 * DeepSeek 账号的余额（管理面板 / 悬浮卡）：每个币种一行「余额 ¥12.34 · 充值 ¥10.34 · 赠送 ¥2.00」，
 * 底部注明更新时间；DeepSeek 按量计费，没有百分比额度。自定义 Base URL 的 API Key 不查余额。
 */
export function DshQuotaView({ a, now }: { a: DshAccountEntry; now?: number }) {
  const unified = useContext(CardQuota);
  const q = unified ? unified.detail && 'balance' in unified.detail && 'wallets' in unified.detail.balance ? unified.detail.balance : null : a.quota;
  if (a.baseUrl) {
    return <span className="cz-acctq__hint" title={`请求发往 ${a.baseUrl}，不是 DeepSeek 官方地址，不查询余额`}>自定义地址 · 不查询余额</span>;
  }
  if (!q) {
    return a.loggedIn === null ? <LinesSkeleton /> : <span className="cz-acctq__hint">暂无余额信息 · 按量计费</span>;
  }
  if (!q.wallets.length) return <span className="cz-acctq__hint">账户没有余额 · 按量计费</span>;
  const low = unified ? unified.windows.some(w => w.severity === 'critical') : dshBalanceLow(q);
  const ago = formatRelativeTime(q.fetchedAt, now);
  return (
    <span className="cz-acctq-lines">
      {q.wallets.map((w) => {
        const detail = walletDetail(w);
        return (
          <span key={w.currency} className={`cz-acctq-bal cz-acctq-bal--line${low ? ' is-critical' : ''}`}>
            <span className="cz-acctq__name">余额</span>
            <span className="cz-acctq-bal__amt">{formatMoney(w.total, w.currency)}</span>
            {detail && <span className="cz-acctq-bal__note" title={detail}>{detail}</span>}
          </span>
        );
      })}
      <span className="cz-acctq__updated" title={`更新于 ${formatAbsoluteTime(q.fetchedAt)}`}>
        {low ? '余额不足，委派可能失败 · ' : ''}{ago === '刚刚' ? '刚刚更新' : `${ago}更新`} · 按量计费
      </span>
    </span>
  );
}

/** Kiro 账号的额度（管理面板）；失败时显示「额度读取失败」 */
export function KiroQuotaView({ state, now }: { state: KiroBalanceState; now?: number }) {
  const unified = useContext(CardQuota);
  if (state.status === 'loading') return <LinesSkeleton />;
  if (state.status !== 'ok') return <span className="cz-acctq__hint">额度读取失败</span>;
  const windows = unified ? displayWindows(unified) : kiroWindows(state.info);
  return windows.length ? <QuotaLines windows={windows} now={now} /> : <span className="cz-acctq__hint">暂无额度信息</span>;
}
