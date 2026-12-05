// 每日签到浮层面板：L2 环形进度头部 + L1 账号卡片列表 + 底栏自动签到预告。
// 基准对齐 .cz-2fa-pop（360px 宽，磨砂玻璃，≤600px 全屏），控件采用 S-A 单色反白风格。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ApiError, api } from '../../core/api';
import type { CheckinAccount, CheckinOverview } from '../../core/checkin/types';
import { Icon } from '../icons/Icon';
import { MiniSwitch } from '../toolbox/MiniSwitch';
import { inertLeaving, useAlwaysPresence } from '../twofa/motion';
import './CheckinPanel.css';

export interface CheckinClient {
  getStatus: (refresh?: boolean) => Promise<CheckinOverview>;
  claim: (id: string) => Promise<CheckinAccount>;
  setAuto: (id: string, auto: boolean) => Promise<{ ok: true }>;
}

const defaultClient: CheckinClient = {
  getStatus: (refresh = false) => api.checkinStatus(refresh),
  claim: (id: string) => api.checkinClaim(id),
  setAuto: (id: string, auto: boolean) => api.checkinAuto(id, auto),
};

export interface CheckinPanelProps {
  open: boolean;
  onClose: () => void;
  /** 可选自定义数据源（供 ?dev=checkin-panel 调试页与单测使用） */
  client?: CheckinClient;
  /** 概览数据变更时通知外部（同步顶栏/工具箱警告点） */
  onOverviewChange?: (overview: CheckinOverview) => void;
  /** 可选初始概览（如外部预取缓存） */
  initialOverview?: CheckinOverview | null;
  /** 固定“今天”在一周中的索引（0=周一…6=周日），不传则按本机当前星期计算 */
  todayIndex?: number;
  /** 强制窄屏全屏样式（供 dev 页调试） */
  forceNarrow?: boolean;
  /** 内联渲染（供 dev 页多态并排展示，不走 Portal） */
  inline?: boolean;
  /** 禁止点击外部关闭（供 dev 页调试） */
  disableOutsideClose?: boolean;
}

const WEEK_LABELS = ['一', '二', '三', '四', '五', '六', '日'];
const RING_R = 19;
const RING_CIRC = 2 * Math.PI * RING_R;

function getTodayIndex(): number {
  // 活动按北京时间计日，周一 = 0 .. 周日 = 6
  return (new Date(Date.now() + 8 * 3600_000).getUTCDay() + 6) % 7;
}

function accountInitial(nickname: string): string {
  const trimmed = nickname.trim();
  if (!trimmed) return '?';
  const ch = Array.from(trimmed)[0] ?? '?';
  return /^[a-z]$/.test(ch) ? ch.toUpperCase() : ch;
}

function formatEndDate(endTime: string): string {
  if (!endTime) return '';
  // 支持 ISO 字符串或 YYYY-MM-DD / MM/DD
  const m = endTime.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) {
    return `${Number(m[2])}/${Number(m[3])}`;
  }
  const d = new Date(endTime);
  if (!Number.isNaN(d.getTime())) {
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }
  return endTime;
}

function formatHHMM(ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '--:--';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/** 额度数值：千分位，最多两位小数 */
function formatCredits(n: number): string {
  return n.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
}

/** 额度变化：带符号（减号用 U+2212），无数据显示 — */
function BalanceDelta({ value }: { value: number | null | undefined }) {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return <span className="cz-ck-delta is-none">—</span>;
  }
  const rounded = Math.round(value * 100) / 100;
  const cls = rounded > 0 ? ' is-up' : rounded < 0 ? ' is-down' : '';
  const text = rounded > 0 ? `+${formatCredits(rounded)}` : rounded < 0 ? `−${formatCredits(-rounded)}` : '±0';
  return <span className={`cz-ck-delta cz-ck-num${cls}`}>{text}</span>;
}

function recalcTotals(accounts: CheckinAccount[]): { todayCredit: number; totalCredits: number } {
  let todayCredit = 0;
  let totalCredits = 0;
  for (const a of accounts) {
    todayCredit += a.todayCredit || 0;
    totalCredits += a.totalCredits || 0;
  }
  return { todayCredit, totalCredits };
}

function StreakFlame({ active }: { active: boolean }) {
  return (
    <svg
      width={12}
      height={12}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={`cz-ck-flame${active ? ' is-active' : ''}`}
    >
      <path d="M8.5 2.1c.2 2.2 2.2 3.3 3.2 5 .8 1.4.8 3.2-.2 4.6-1 1.4-2.4 2-3.7 2-2.4 0-4.3-1.8-4.3-4.3 0-1.6.7-3 1.7-4 .2 1 .8 1.6 1.5 1.7-.3-1.9.4-3.8 1.8-5z" />
      <path d="M8.1 8.6c.9.8 1.3 1.5 1.3 2.2a1.45 1.45 0 0 1-2.9 0c0-.7.6-1.4 1.6-2.2z" />
    </svg>
  );
}

function AnimatedCheck({ animate }: { animate: boolean }) {
  return (
    <svg
      width={12}
      height={12}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={`cz-ck-signed__ic${animate ? ' is-draw' : ''}`}
    >
      <path d="M3.2 8.4l3.1 3.1 6.5-6.8" />
    </svg>
  );
}

export default function CheckinPanel({
  open,
  onClose,
  client = defaultClient,
  onOverviewChange,
  initialOverview = null,
  todayIndex,
  forceNarrow = false,
  inline = false,
  disableOutsideClose = false,
}: CheckinPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const { mounted, leaving } = useAlwaysPresence(open, panelRef, 130);

  const [overview, setOverview] = useState<CheckinOverview | null>(initialOverview);
  const [loading, setLoading] = useState(!initialOverview);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [justSignedIds, setJustSignedIds] = useState<Record<string, boolean>>({});
  const [anchorPos, setAnchorPos] = useState<{ top: number; right: number } | null>(null);

  const reqSeq = useRef(0);
  const onOverviewChangeRef = useRef(onOverviewChange);
  onOverviewChangeRef.current = onOverviewChange;

  const commitOverview = useCallback((next: CheckinOverview) => {
    setOverview(next);
    setLoadError(null);
    onOverviewChangeRef.current?.(next);
  }, []);

  // 同步外部传入的 initialOverview（如 dev 页切换预设）
  useEffect(() => {
    if (initialOverview) {
      setOverview(initialOverview);
      setLoading(false);
    }
  }, [initialOverview]);

  // 打开时先读缓存（GET /api/checkin），再拉实时数据（GET /api/checkin?refresh=1）
  useEffect(() => {
    if (!open) return;
    const seq = ++reqSeq.current;
    setJustSignedIds({});
    let freshSettled = false;

    if (!overview) setLoading(true);

    client
      .getStatus(false)
      .then((cached) => {
        if (seq !== reqSeq.current || freshSettled) return;
        commitOverview(cached);
        setLoading(false);
      })
      .catch(() => {
        // 缓存读取失败不阻断 refresh
      });

    client
      .getStatus(true)
      .then((fresh) => {
        if (seq !== reqSeq.current) return;
        freshSettled = true;
        commitOverview(fresh);
        setLoading(false);
      })
      .catch((err) => {
        if (seq !== reqSeq.current) return;
        freshSettled = true;
        setLoading(false);
        setOverview((cur) => {
          if (!cur) {
            setLoadError(err instanceof Error ? err.message : '加载签到信息失败');
          }
          return cur;
        });
      });
  }, [open, client, commitOverview]);

  // 非标题栏场景下若顶栏有触发按钮，与工具箱/顶栏对齐
  useLayoutEffect(() => {
    if (!open || inline || forceNarrow) {
      setAnchorPos(null);
      return;
    }
    if (window.matchMedia?.('(max-width: 600px)').matches) {
      setAnchorPos(null);
      return;
    }
    const trigger =
      document.querySelector<HTMLElement>('[data-checkin-trigger]') ??
      document.querySelector<HTMLElement>('[data-toolbox-trigger]');
    if (!trigger) {
      setAnchorPos(null);
      return;
    }
    const r = trigger.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) {
      setAnchorPos(null);
      return;
    }
    setAnchorPos({
      top: Math.round(r.bottom + 6),
      right: Math.max(12, Math.round(window.innerWidth - r.right)),
    });
  }, [open, inline, forceNarrow]);

  // 点击外部关闭
  useEffect(() => {
    if (!open || inline || disableOutsideClose) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (panelRef.current?.contains(target)) return;
      if (
        target.closest('[data-checkin-trigger]') ||
        target.closest('[data-toolbox-trigger]') ||
        target.closest('cosyee-titlebar')
      ) {
        return;
      }
      onClose();
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open, inline, disableOutsideClose, onClose]);

  // Esc 关闭
  useEffect(() => {
    if (!open || inline) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, inline, onClose]);

  const handleClaim = useCallback(
    async (id: string) => {
      setOverview((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          accounts: prev.accounts.map((a) =>
            a.id === id ? { ...a, state: 'signing', error: undefined } : a,
          ),
        };
      });

      try {
        const updated = await client.claim(id);
        setJustSignedIds((prev) => ({ ...prev, [id]: true }));
        setOverview((prev) => {
          if (!prev) return prev;
          const accounts = prev.accounts.map((a) => (a.id === id ? updated : a));
          const totals = recalcTotals(accounts);
          const nextRun =
            prev.nextRun?.accountId === id ? null : prev.nextRun;
          const next: CheckinOverview = {
            ...prev,
            accounts,
            nextRun,
            todayCredit: totals.todayCredit,
            totalCredits: totals.totalCredits,
          };
          onOverviewChangeRef.current?.(next);
          return next;
        });
      } catch (err) {
        // 409 按今日已签处理
        if (err instanceof ApiError && err.status === 409) {
          setJustSignedIds((prev) => ({ ...prev, [id]: true }));
          const dayIdx = todayIndex ?? getTodayIndex();
          setOverview((prev) => {
            if (!prev) return prev;
            const accounts = prev.accounts.map((a) => {
              if (a.id !== id) return a;
              const nextWeek = Array.isArray(a.weekProgress) && a.weekProgress.length === 7
                ? [...a.weekProgress]
                : [false, false, false, false, false, false, false];
              nextWeek[dayIdx] = true;
              const daily = prev.activity?.dailyCredit ?? 0;
              return {
                ...a,
                state: 'checked' as const,
                error: undefined,
                weekProgress: nextWeek,
                todayCredit: a.todayCredit || daily,
              };
            });
            const totals = recalcTotals(accounts);
            const next: CheckinOverview = {
              ...prev,
              accounts,
              nextRun: prev.nextRun?.accountId === id ? null : prev.nextRun,
              todayCredit: totals.todayCredit,
              totalCredits: totals.totalCredits,
            };
            onOverviewChangeRef.current?.(next);
            return next;
          });
          // 静默拉一次最新状态以对齐积分和下次自动签到
          client.getStatus(false).then((fresh) => commitOverview(fresh)).catch(() => {});
          return;
        }

        const reason = err instanceof Error ? err.message : '签到失败';
        setOverview((prev) => {
          if (!prev) return prev;
          const accounts = prev.accounts.map((a) =>
            a.id === id ? { ...a, state: 'failed' as const, error: reason } : a,
          );
          const next: CheckinOverview = { ...prev, accounts };
          onOverviewChangeRef.current?.(next);
          return next;
        });
      }
    },
    [client, commitOverview, todayIndex],
  );

  const handleToggleAuto = useCallback(
    async (id: string, nextAuto: boolean) => {
      setOverview((prev) => {
        if (!prev) return prev;
        const accounts = prev.accounts.map((a) =>
          a.id === id ? { ...a, auto: nextAuto } : a,
        );
        const next: CheckinOverview = { ...prev, accounts };
        onOverviewChangeRef.current?.(next);
        return next;
      });
      try {
        await client.setAuto(id, nextAuto);
      } catch {
        // 失败时回滚
        setOverview((prev) => {
          if (!prev) return prev;
          const accounts = prev.accounts.map((a) =>
            a.id === id ? { ...a, auto: !nextAuto } : a,
          );
          const next: CheckinOverview = { ...prev, accounts };
          onOverviewChangeRef.current?.(next);
          return next;
        });
      }
    },
    [client],
  );

  if (!inline && !mounted) return null;

  const dayIdx = todayIndex ?? getTodayIndex();
  const accounts = overview?.accounts ?? [];
  const totalCount = accounts.length;
  const signedCount = accounts.filter((a) => a.state === 'checked').length;
  const todayCredit = overview?.todayCredit ?? 0;
  const activity = overview?.activity ?? null;
  const dashOffset = totalCount > 0 ? RING_CIRC * (1 - signedCount / totalCount) : RING_CIRC;

  const nextRunAcc = overview?.nextRun
    ? accounts.find((a) => a.id === overview.nextRun!.accountId) ?? null
    : null;

  const subtitle = activity
    ? `${activity.themeName} · 第 ${activity.season} 季${activity.endTime ? ` · 截至 ${formatEndDate(activity.endTime)}` : ''}`
    : '暂无进行中的签到活动';

  let footMain = '暂无计划中的自动签到';
  if (overview?.nextRun && nextRunAcc) {
    footMain = `下一次自动签到：${nextRunAcc.nickname} ${formatHHMM(overview.nextRun.at)}`;
  } else if (totalCount > 0 && signedCount === totalCount) {
    footMain = '今日账号已全部完成签到';
  }

  const content = (
    <div
      ref={panelRef}
      className={`cz-ck-pop${inline ? ' is-inline' : ''}${leaving && !inline ? ' is-leaving' : ''}${forceNarrow ? ' is-narrow' : ''}`}
      role="dialog"
      aria-label="每日签到"
      style={!inline && !forceNarrow && anchorPos ? { top: anchorPos.top, right: anchorPos.right } : undefined}
      {...(!inline ? inertLeaving(leaving) : {})}
    >
      {/* L2 环形进度头部 */}
      <div className="cz-ck-head">
        <div className="cz-ck-ring" aria-label={`今日已签 ${signedCount}/${totalCount}`}>
          <svg width="46" height="46" viewBox="0 0 46 46" aria-hidden="true">
            <circle cx="23" cy="23" r={RING_R} className="cz-ck-ring__track" />
            <circle
              cx="23"
              cy="23"
              r={RING_R}
              className="cz-ck-ring__arc"
              strokeDasharray={RING_CIRC}
              strokeDashoffset={dashOffset}
            />
          </svg>
          <span className="cz-ck-ring__txt cz-ck-num">
            {signedCount}/{totalCount}
          </span>
        </div>
        <div className="cz-ck-head-info">
          <div className="cz-ck-head-title cz-ck-num">今日已领 {todayCredit} 积分</div>
          <div className="cz-ck-head-sub" title={subtitle}>{subtitle}</div>
        </div>
        <button
          type="button"
          className="cz-ck-close-narrow"
          onClick={onClose}
          title="关闭"
          aria-label="关闭每日签到"
        >
          <Icon name="close" size={16} />
        </button>
      </div>

      {/* 额度汇总：剩余总额 + 今日/昨日变化（按每日快照计算） */}
      {typeof overview?.balance === 'number' && (
        <div className="cz-ck-bal" aria-label="额度汇总">
          <div className="cz-ck-bal__stat is-main">
            <span className="cz-ck-bal__lbl">剩余额度</span>
            <span className="cz-ck-bal__val cz-ck-num">{formatCredits(overview.balance)}</span>
          </div>
          <div className="cz-ck-bal__stat">
            <span className="cz-ck-bal__lbl">今日变化</span>
            <BalanceDelta value={overview.balanceToday} />
          </div>
          <div className="cz-ck-bal__stat">
            <span className="cz-ck-bal__lbl">昨日变化</span>
            <BalanceDelta value={overview.balanceYesterday} />
          </div>
        </div>
      )}

      {/* L1 账号卡片列表 */}
      <div className="cz-ck-body">
        {loading && accounts.length === 0 ? (
          <div className="cz-ck-empty">
            <span className="cz-ck-spin cz-ck-spin--muted" aria-hidden="true" />
            <span>正在获取签到状态…</span>
          </div>
        ) : loadError && accounts.length === 0 ? (
          <div className="cz-ck-empty cz-ck-empty--err">{loadError}</div>
        ) : accounts.length === 0 ? (
          <div className="cz-ck-empty">暂无可签到的账号</div>
        ) : (
          accounts.map((acc) => {
            const isPending = acc.state === 'unchecked' || acc.state === 'failed';
            const isDisabledAccount = acc.state === 'expired' || acc.state === 'unavailable';
            const week =
              Array.isArray(acc.weekProgress) && acc.weekProgress.length === 7
                ? acc.weekProgress
                : [false, false, false, false, false, false, false];
            return (
              <div
                key={acc.id}
                data-checkin-account={acc.id}
                className={`cz-ck-card${isPending ? ' is-pending' : ''}${isDisabledAccount ? ' is-muted' : ''}`}
              >
                <div className="cz-ck-row1">
                  <span className="cz-ck-av" aria-hidden="true">
                    {accountInitial(acc.nickname)}
                  </span>
                  <span className="cz-ck-name" title={acc.nickname}>
                    {acc.nickname}
                  </span>
                  <div className="cz-ck-controls">
                    <label
                      className={`cz-ck-auto${isDisabledAccount ? ' is-disabled' : ''}`}
                      title="自动签到"
                    >
                      <span>自动</span>
                      <MiniSwitch
                        checked={acc.auto}
                        disabled={isDisabledAccount}
                        onChange={(next) => handleToggleAuto(acc.id, next)}
                        label={`${acc.nickname}自动签到`}
                      />
                    </label>
                    <div className="cz-ck-act">
                      {acc.state === 'checked' ? (
                        <span className="cz-ck-signed">
                          <AnimatedCheck animate={!!justSignedIds[acc.id]} />
                          <span>已签到</span>
                        </span>
                      ) : acc.state === 'signing' ? (
                        <button
                          type="button"
                          className="cz-ck-btn is-loading"
                          disabled
                          aria-label="签到中"
                        >
                          <span className="cz-ck-spin" aria-hidden="true" />
                        </button>
                      ) : acc.state === 'failed' ? (
                        <button
                          type="button"
                          className="cz-ck-retry"
                          title={acc.error || '签到失败，点击重试'}
                          onClick={() => handleClaim(acc.id)}
                        >
                          失败 · 重试
                        </button>
                      ) : acc.state === 'expired' ? (
                        <span className="cz-ck-muted">登录已过期</span>
                      ) : acc.state === 'unavailable' ? (
                        <span className="cz-ck-muted">未登录</span>
                      ) : (
                        <button
                          type="button"
                          className="cz-ck-btn"
                          onClick={() => handleClaim(acc.id)}
                        >
                          签到
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                <div className="cz-ck-row2">
                  <span className="cz-ck-streak">
                    <StreakFlame active={acc.streakDays > 0} />
                    <span className="cz-ck-num">连续 {acc.streakDays} 天</span>
                  </span>
                  <div className="cz-ck-week" aria-label="本周签到进度">
                    {week.map((done, i) => {
                      const isToday = i === dayIdx;
                      const isFuture = i > dayIdx;
                      return (
                        <span key={WEEK_LABELS[i]} className="cz-ck-wcol">
                          <span className={`cz-ck-wlbl${isToday ? ' is-today' : ''}`}>
                            {WEEK_LABELS[i]}
                          </span>
                          <span
                            className={`cz-ck-wdot${done ? ' is-done' : ''}${isToday ? ' is-today' : ''}${isFuture ? ' is-future' : ''}`}
                            title={`周${WEEK_LABELS[i]}${done ? '（已签）' : isToday ? '（今天）' : isFuture ? '（未到）' : '（未签）'}`}
                          />
                        </span>
                      );
                    })}
                  </div>
                  <span className="cz-ck-total cz-ck-num" title="签到累计领取">累计 {acc.totalCredits}</span>
                </div>

                {typeof acc.balance === 'number' && (
                  <div
                    className="cz-ck-row3"
                    title={acc.balanceAt ? `额度更新于 ${formatHHMM(acc.balanceAt)}` : undefined}
                  >
                    <span className="cz-ck-bal-acc">
                      <span className="cz-ck-bal-acc__lbl">余额</span>
                      <span className="cz-ck-bal-acc__val cz-ck-num">{formatCredits(acc.balance)}</span>
                      {acc.planName && <span className="cz-ck-plan">{acc.planName}</span>}
                    </span>
                    <span className="cz-ck-bal-chg">
                      <span>今日</span>
                      <BalanceDelta value={acc.balanceToday} />
                      <span className="cz-ck-bal-chg__sep" aria-hidden="true">·</span>
                      <span>昨日</span>
                      <BalanceDelta value={acc.balanceYesterday} />
                    </span>
                  </div>
                )}

                {acc.state === 'failed' && acc.error && (
                  <div className="cz-ck-err" title={acc.error}>
                    {acc.error}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* 底栏 */}
      <div className="cz-ck-foot">
        <span className="cz-ck-foot-main cz-ck-num" title={footMain}>
          {footMain}
        </span>
        <span className="cz-ck-foot-sub">账号间隔 10–15 分钟</span>
      </div>
    </div>
  );

  if (inline) return content;
  return createPortal(content, document.body);
}
