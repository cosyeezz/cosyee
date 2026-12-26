// 输入框右下角的订阅额度：一个小圆环（颜色随最紧张的那条限制变化），点开看当前会话 / 本周 / 模型专属额度。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AccountRow, CodexQuotaWindow, UsageInfo, UsageLimit } from '@cosyee/shared';
import { quotaSeverity } from '@cosyee/shared';
import { scheduleIdle } from '../../core/idle';
import { leavingProps, usePresence } from '../motion/usePresence';
import { agyWindows, codexWindows } from '../sidebar/AccountQuota';
import { useDismiss } from '../sidebar/useDismiss';
import { limitTitle, resetText, worstLimit } from './format';
import './UsageMeter.css';

export interface UsageMeterProps {
  /** 取额度快照。'turn' 同时通知采集，不使用通知接口的返回值。 */
  load: (refresh: boolean | 'turn') => Promise<UsageInfo | null>;
  /** 仅用于比较会话和账号身份；同一目标的快照更新可更换 load。 */
  usageTarget?: object;
  /** 已订阅的有效本地快照；null 即刻撤下展示，未提供时沿用异步读取。 */
  usageSnapshot?: UsageInfo | null;
  /** 同一目标一轮结束（running 由 true 变 false）时重新取一次 */
  running: boolean;
}

const RING_R = 6.5;
const RING_C = 2 * Math.PI * RING_R;

function Bar({ l }: { l: UsageLimit }) {
  const segs = l.kind === 'weekly' ? l.shares ?? [] : [];
  const segTotal = Math.min(l.percent, segs.reduce((a, s) => a + s.percent, 0));
  const note = l.kind === 'scoped' && l.allowance != null ? `最多可使用您每周限额的 ${l.allowance}%` : null;
  return (
    <div className={`cz-usage__row is-${quotaSeverity(l.percent, l.severity)}`}>
      <div className="cz-usage__label">
        <div className="cz-usage__title">{limitTitle(l)}</div>
        {note && <div className="cz-usage__sub">{note}</div>}
        <div className="cz-usage__sub">{resetText(l.resetsAt)}</div>
      </div>
      <div className="cz-usage__track" role="progressbar" aria-valuenow={l.percent} aria-valuemin={0} aria-valuemax={100}>
        <div className="cz-usage__fill" style={{ width: `${l.percent}%` }} />
        {/* 每周额度里被模型专属额度占掉的部分，用较浅的颜色盖在前面 */}
        {segTotal > 0 && <div className="cz-usage__fill cz-usage__fill--share" style={{ width: `${segTotal}%` }} />}
      </div>
      <div className="cz-usage__pct">已使用 {l.percent}%</div>
    </div>
  );
}

const validPercent = (n: number) => Number.isFinite(n) && n >= 0 && n <= 100;

/** 旧快照可能只有采集时间 at；按原重置时间排除已过期窗口。 */
export function usageForMeter(info: UsageInfo, now?: number): UsageInfo {
  if (!Array.isArray(info.limits)) return { ...info, limits: [] };
  const limits = info.limits.filter((l) => {
    if (!l || !validPercent(l.percent)) return false;
    return l.resetsAt === null || (Number.isFinite(l.resetsAt) && (now === undefined || l.resetsAt > now));
  });
  return { ...info, limits };
}

// codexWindows 会将百分比夹到 0–100，先剔除原始值异常的窗口，保留同组的有效窗口。
const codexWindow = (w: CodexQuotaWindow | null) => w && validPercent(w.usedPercent) ? w : null;

export function snapshotUsageForMeter(row: AccountRow, now: number): UsageInfo | null {
  if (row.quota.status !== 'ok') return null;
  if (row.family === 'claude') {
    const value = row.quota.value;
    return value.kind === 'claude' ? usageForMeter(value.info, now) : null;
  }
  if (row.family !== 'agy' && row.family !== 'codex') return null;
  const windows = row.family === 'agy' ? agyWindows(row.quota.value) : codexWindows({
    ...row.quota.value,
    groups: row.quota.value.groups.map(g => ({ ...g, primary: codexWindow(g.primary), secondary: codexWindow(g.secondary) })),
  });
  return usageForMeter({
    at: row.family === 'agy' ? row.quota.value.at : row.quota.value.fetchedAt,
    limits: windows.map(w => ({
      kind: 'scoped', model: w.group ? `${w.group} · ${w.label}` : w.label,
      percent: w.percent, severity: w.severity, resetsAt: w.resetsAt,
    })),
  }, now);
}

export function UsageMeter({ load, running, usageTarget = load, usageSnapshot }: UsageMeterProps) {
  const [loaded, setLoaded] = useState<UsageInfo | null>(null);
  const subscribed = usageSnapshot !== undefined;
  const info = subscribed ? usageSnapshot : loaded;
  // false 允许正常退场；目标变化或快照失效时用 null 直接卸下，避免退场层换成新额度。
  const [panelOpen, setOpen] = useState<boolean | null>(null);
  const open = panelOpen === true;
  const boxRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const gen = useRef(0);
  const displayed = useRef(usageTarget);
  useLayoutEffect(() => {
    const changed = displayed.current !== usageTarget;
    displayed.current = usageTarget;
    if (changed) setOpen(null);
    // 仅异步读取在同一目标等待期间保留尚有效的窗口。
    if (subscribed || changed) setLoaded(null);
    else {
      const now = Date.now();
      setLoaded(last => last && usageForMeter(last, now));
    }
    return () => { gen.current++; };
  }, [load, usageTarget, subscribed]);
  useLayoutEffect(() => {
    if (!info?.limits.length) setOpen(null);
  }, [info]);
  const fetchIt = useCallback((refresh: boolean | 'turn') => {
    const g = ++gen.current;
    load(refresh).catch(() => null).then((u) => {
      if (g !== gen.current || subscribed) return;
      setLoaded(u && usageForMeter(u, Date.now()));
    });
  }, [load, subscribed]);

  const firstLoad = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    const initial = firstLoad.current;
    firstLoad.current = false;
    if (subscribed) return;
    // 弹层已打开时立即刷新；首屏沿用空闲调度。
    if (openRef.current) {
      fetchIt(false);
      return;
    }
    return scheduleIdle(() => fetchIt(false), {
      delayMs: initial ? 1200 : 200,
      timeoutMs: initial ? 2500 : 1000,
    });
  }, [fetchIt, usageTarget, subscribed]);
  // undefined 表示尚未运行，null 表示本轮已换过目标，即使切回原目标也不能继承。
  const owner = useRef<object | null>();
  useEffect(() => {
    if (running) {
      if (owner.current === undefined) owner.current = usageTarget;
      else if (owner.current !== usageTarget) owner.current = null;
      return;
    }
    const completed = owner.current === usageTarget;
    owner.current = undefined;
    if (completed) fetchIt('turn');
  }, [running, usageTarget, fetchIt]);

  const close = useCallback(() => setOpen(false), []);
  const visible = open && !!info?.limits.length;
  useDismiss(visible, boxRef, close);
  const { mounted: present, leaving } = usePresence(visible, panelRef);
  const mounted = present && panelOpen !== null;

  // 没有订阅额度（API / Kiro 账号返回 null，或没有任何限制）就不显示圆环
  if (!info?.limits.length) return null;
  const worst = worstLimit(info.limits);
  const pct = worst?.percent ?? 0;

  return (
    <div className="cz-usage" ref={boxRef}>
      <button
        type="button"
        className={`cz-usage__btn is-${quotaSeverity(worst?.percent, worst?.severity)}${open ? ' is-open' : ''}`}
        title={worst ? `订阅额度：${limitTitle(worst)}已使用 ${pct}%` : '订阅额度'}
        aria-haspopup="dialog"
        aria-expanded={open}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          if (!open) fetchIt(true);
          setOpen((v) => !v);
        }}
      >
        <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
          <circle className="cz-usage__ring-bg" cx="9" cy="9" r={RING_R} fill="none" strokeWidth="2" />
          <circle
            className="cz-usage__ring"
            cx="9"
            cy="9"
            r={RING_R}
            fill="none"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={`${(RING_C * pct) / 100} ${RING_C}`}
            transform="rotate(-90 9 9)"
          />
        </svg>
      </button>
      {mounted && (
        <div ref={panelRef} className={`cz-usage__panel cz-pop${leaving ? ' is-leaving' : ''}`} role="dialog" aria-label="订阅额度" {...leavingProps(leaving)}>
          {info.limits.map((l, i) => <Bar key={`${l.kind}:${l.model ?? ''}:${i}`} l={l} />)}
        </div>
      )}
    </div>
  );
}
