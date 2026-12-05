// 账号的额度显示。所有额度先换成统一的「窗口」（名称、百分比、颜色、重置时间），再按两种样式画：
// - QuotaBrief：账号弹层里每个账号一行「5h ━━━ 94% 2小时14分后」，只显示最先重置的那个窗口，全部额度在悬浮详情卡（AccountCard）里；
// - QuotaLines：管理面板卡片里的全部窗口，一条一行「5h ━━━ 71% 2小时30分后重置」，Antigravity 按模型组分段。
// 名称统一：Claude 的会话窗口和 Antigravity 的 5 小时窗口都叫「5h」，周额度叫「本周」，Kiro 的月度额度叫「本月」。
// 颜色阈值沿用输入框里的额度面板（severity：normal / warning / critical → 主题色 / 警告色 / 危险色）。
// 进度条第一次出现时从 0 长到目标值（transform: scaleX + @starting-style），数据刷新时从当前值平滑过渡，减少动态效果时不动。
import type { CSSProperties, ReactNode } from 'react';
import type { AgyQuota, CodeBuddyCredits, CodeBuddyQuotaObserved, CodexQuota, DshAccountEntry, DshQuota, DshWallet, KiroBalance, UsageInfo, UsageSeverity } from '@cosyee/shared';
import { CODEBUDDY_CNY_PER_CREDIT } from '@cosyee/shared';
import { formatCredits, formatCreditsDelta } from '../checkin/credits';
import { limitShortTitle, resetBrief, resetShort } from '../usage/format';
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
  percent: number;
  severity: UsageSeverity;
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

const WINDOW_SHORT: Record<string, string> = { '5h': '5h', weekly: '本周' };

/** Claude 订阅的各条限制 */
export function claudeWindows(info: UsageInfo): QuotaWindow[] {
  return (info.limits ?? []).map((l, i) => ({
    key: `${l.kind}:${l.model ?? ''}:${i}`,
    label: l.kind === 'session' ? '5h' : limitShortTitle(l),
    percent: l.percent,
    severity: l.severity,
    resetsAt: l.resetsAt,
  }));
}

/** Antigravity 各模型组的各窗口 */
export function agyWindows(q: AgyQuota): QuotaWindow[] {
  return (q.groups ?? []).flatMap((g) =>
    g.buckets.map((b) => ({
      key: `${g.name}:${b.window}`,
      label: WINDOW_SHORT[b.window] ?? b.window,
      percent: b.percent,
      severity: b.severity,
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
      severity: codexSeverity(x.percent),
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
      const percent = Math.max(0, Math.min(100, Math.round((g.used / g.total) * 100)));
      const slice = isSliceGroup(g);
      const expiry = g.expiresAt && g.expiresAt > now ? expiryText(g.expiresAt, now) : null;
      const farReset = g.resetsAt && g.resetsAt - now > 2 * DAY ? `${shortDate(g.resetsAt)}重置` : undefined;
      return {
        key: `cr:${g.kind || g.name}`,
        label: slice ? '今日' : creditGroupLabel(g.name, g.kind),
        percent,
        severity: codexSeverity(percent),
        resetsAt: g.resetsAt ?? null,
        resetText: expiry ?? farReset,
        tip: `${slice ? '今日切片额度' : g.name}：已用 ${formatCredits(g.used)} / ${formatCredits(g.total)} ≈ ${cny(g.used)}，剩余 ${formatCredits(g.remain)} ≈ ${cny(g.remain)}（${PRICE_NOTE}）${
          g.resetsAt ? `；${formatAbsoluteTime(g.resetsAt)} 重置` : ''
        }${g.expiresAt && g.expiresAt > now ? `；最早 ${formatAbsoluteTime(g.expiresAt)} 过期，届时作废 ${formatCredits(g.expiringCredits ?? 0)} 积分` : ''}`,
      };
    });
  // 今日切片放最前
  return [...ws.filter((w) => w.label === '今日'), ...ws.filter((w) => w.label !== '今日')];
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
    const percent = Math.max(0, Math.min(100, Math.round((slice.used / slice.total) * 100)));
    return {
      key: 'cr:today',
      label: '今日',
      percent,
      severity: codexSeverity(percent),
      resetsAt: slice.resetsAt ?? null,
      tip: `今日切片额度已用 ${formatCredits(slice.used)} / ${formatCredits(slice.total)} ≈ ${cny(slice.used)}，剩余 ${formatCredits(slice.remain)}（${PRICE_NOTE}）`,
    };
  }
  if (!c || !c.total || c.total <= 0) return null;
  const used = c.used ?? 0;
  const percent = Math.max(0, Math.min(100, Math.round((used / c.total) * 100)));
  return {
    key: 'cr:total',
    label: '积分',
    percent,
    severity: codexSeverity(percent),
    resetsAt: null,
    tip: `积分已用 ${formatCredits(used)} / ${formatCredits(c.total)} ≈ ${cny(used)}，剩余 ${formatCredits(c.credits)} ≈ ${cny(c.credits)}（${PRICE_NOTE}）`,
  };
}

const codexSeverity = (usedPercent: number): UsageSeverity =>
  usedPercent >= 90 ? 'critical' : usedPercent >= 75 ? 'warning' : 'normal';

/** Codex 窗口时长 → 友好名称：300 →「5 小时」、10080 →「每周」、其余按分钟 / 小时 / 天 */
export function codexWindowLabel(windowMins: number | null, slot: 'primary' | 'secondary'): string {
  if (windowMins == null || !Number.isFinite(windowMins) || windowMins <= 0) {
    return slot === 'primary' ? '5 小时' : '每周';
  }
  if (windowMins === 300) return '5 小时';
  if (windowMins === 10080) return '每周';
  if (windowMins < 60) return `${Math.round(windowMins)} 分钟`;
  if (windowMins < 1440) {
    const h = windowMins / 60;
    return `${Number.isInteger(h) ? h : Number(h.toFixed(1))} 小时`;
  }
  const d = windowMins / 1440;
  return `${Number.isInteger(d) ? d : Number(d.toFixed(1))} 天`;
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
      const p = Math.max(0, Math.min(100, Math.round(g.primary.usedPercent)));
      out.push({
        key: `${g.limitId}:primary`,
        label: codexWindowLabel(g.primary.windowMins, 'primary'),
        percent: p,
        severity: codexSeverity(p),
        resetsAt: g.primary.resetsAt,
        group,
      });
    }
    if (g.secondary) {
      const p = Math.max(0, Math.min(100, Math.round(g.secondary.usedPercent)));
      out.push({
        key: `${g.limitId}:secondary`,
        label: codexWindowLabel(g.secondary.windowMins, 'secondary'),
        percent: p,
        severity: codexSeverity(p),
        resetsAt: g.secondary.resetsAt,
        group,
      });
    }
    return out;
  });
}

const fmtNum = (n: number) => (Number.isInteger(n) ? String(n) : String(Number(n.toFixed(1))));

/** Kiro 的月度额度 */
export function kiroWindow(info: KiroBalance): QuotaWindow {
  const percent = info.limit > 0 ? Math.min(100, Math.round((info.used / info.limit) * 100)) : 0;
  return {
    key: 'kiro',
    label: '本月',
    percent,
    severity: percent >= 100 ? 'critical' : percent >= 80 ? 'warning' : 'normal',
    resetsAt: info.resetsAt,
    value: `${fmtNum(info.used)} / ${fmtNum(info.limit)}`,
  };
}

/** 最先重置的窗口（没有重置时间的排最后；同时重置时取靠前的） */
export function nearestWindow(ws: QuotaWindow[]): QuotaWindow | null {
  let best: QuotaWindow | null = null;
  for (const w of ws) {
    if (!best || (w.resetsAt ?? Infinity) < (best.resetsAt ?? Infinity)) best = w;
  }
  return best;
}

/** 读屏用的完整说明：「Claude · GPT 5h 63% · 1小时30分后重置」 */
export function windowTip(w: QuotaWindow, now?: number): string {
  const r = resetShort(w.resetsAt, now);
  return `${w.group ? `${w.group} ` : ''}${w.label} ${w.tip ?? w.value ?? `${w.percent}%`}${r ? ` · ${r}` : ''}`;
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

/** 弹层里的一行：窗口名 ━━━ 百分比；loading 时是一条细骨架 */
export function QuotaBrief({ win, loading, now }: { win: QuotaWindow | null; loading?: boolean; now?: number }) {
  if (loading) return <span className="cz-acctq-brief cz-acctq-brief--loading" aria-hidden="true" data-testid="quota-skeleton" />;
  if (!win) return null;
  const reset = resetBrief(win.resetsAt, now);
  return (
    <span className={`cz-acctq-brief cz-acctq__line is-${win.severity}`}>
      <span className="cz-acctq__name">{win.label}</span>
      <Bar percent={win.percent} label={`${win.group ? `${win.group} ` : ''}${win.label}已用`} text={windowTip(win, now)} />
      <span className="cz-acctq__pct">{win.percent}%</span>
      {reset && <span className="cz-acctq-brief__reset" title={resetShort(win.resetsAt, now)}>{reset}</span>}
    </span>
  );
}

function Line({ w, now }: { w: QuotaWindow; now?: number }) {
  const reset = w.resetText ?? resetShort(w.resetsAt, now);
  return (
    <span className={`cz-acctq__line is-${w.severity}${w.value ? ' is-value' : ''}`}>
      <span className="cz-acctq__name" title={w.label}>{w.label}</span>
      <Bar percent={w.percent} label={`${w.group ? `${w.group} ` : ''}${w.label}已用`} />
      <span className="cz-acctq__pct" title={w.tip}>{w.value ?? `${w.percent}%`}</span>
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
  if (state.status === 'loading') return <LinesSkeleton />;
  if (state.status !== 'ok') {
    return <span className="cz-acctq__hint">{state.status === 'fail' ? '额度读取失败' : '暂无额度信息'}</span>;
  }
  return <QuotaLines windows={claudeWindows(state.info)} now={now} />;
}

/** Antigravity 账号的全部额度（管理面板 / 悬浮卡）；showUpdated 为真时在底部显示「x 分钟前更新」 */
export function AgyQuotaView({ quota, now, showUpdated }: { quota: AgyQuota; now?: number; showUpdated?: boolean }) {
  const updated = showUpdated && quota.at > 0 ? formatRelativeTime(quota.at, now) : null;
  const footer = updated ? (
    <span className="cz-acctq__updated" title={`更新于 ${formatAbsoluteTime(quota.at)}`}>
      {updated === '刚刚' ? '刚刚更新' : `${updated}更新`}
    </span>
  ) : null;
  return <QuotaLines windows={agyWindows(quota)} now={now} footer={footer} />;
}

/** Codex 账号的全部额度（管理面板 / 悬浮卡） */
export function CodexQuotaView({ quota, now }: { quota: CodexQuota; now?: number }) {
  const ws = codexWindows(quota);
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
  const ws = [...creditWindows(credits, now), ...codebuddyWindows(quota ?? [], now)];
  if (!ws.length && !credits) return <span className="cz-acctq__hint">暂无积分信息</span>;
  const observedAt = Math.max(0, ...(quota ?? []).map((x) => x.at));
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

/** DeepSeek 账号弹层里的一行：「余额 ¥12.34 · 按量计费」；没有余额信息时不显示 */
export function DshBalanceBrief({ a }: { a: DshAccountEntry }) {
  const q = a.quota;
  if (!q || !q.wallets.length) return null;
  const low = dshBalanceLow(q);
  const tip = q.wallets.map((w) => `${formatMoney(w.total, w.currency)}${walletDetail(w) ? `（${walletDetail(w)}）` : ''}`).join('，');
  return (
    <span className={`cz-acctq-brief cz-acctq-bal${low ? ' is-critical' : ''}`} title={`DeepSeek 按量计费，账户余额 ${tip}`}>
      <span className="cz-acctq__name">余额</span>
      <span className="cz-acctq-bal__amt">{q.wallets.map((w) => formatMoney(w.total, w.currency)).join(' / ')}</span>
      <span className="cz-acctq-bal__note">{low ? '余额不足' : '按量计费'}</span>
    </span>
  );
}

/**
 * DeepSeek 账号的余额（管理面板 / 悬浮卡）：每个币种一行「余额 ¥12.34 · 充值 ¥10.34 · 赠送 ¥2.00」，
 * 底部注明更新时间；DeepSeek 按量计费，没有百分比额度。自定义 Base URL 的 API Key 不查余额。
 */
export function DshQuotaView({ a, now }: { a: DshAccountEntry; now?: number }) {
  const q = a.quota;
  if (a.baseUrl) {
    return <span className="cz-acctq__hint" title={`请求发往 ${a.baseUrl}，不是 DeepSeek 官方地址，不查询余额`}>自定义地址 · 不查询余额</span>;
  }
  if (!q) {
    return a.loggedIn === null ? <LinesSkeleton /> : <span className="cz-acctq__hint">暂无余额信息 · 按量计费</span>;
  }
  if (!q.wallets.length) return <span className="cz-acctq__hint">账户没有余额 · 按量计费</span>;
  const low = dshBalanceLow(q);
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
  if (state.status === 'loading') return <LinesSkeleton />;
  if (state.status !== 'ok') return <span className="cz-acctq__hint">额度读取失败</span>;
  return <QuotaLines windows={[kiroWindow(state.info)]} now={now} />;
}
