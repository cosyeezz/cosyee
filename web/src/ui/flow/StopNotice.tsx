// 出错轮下方的停止提示条：显示自动重试倒计时 / 进行态 / 失败或停止原因，以及立即重试 / 交给新会话 / 取消按钮。
// 额度等待倒计时时可选「到点后」做什么：自动重试，或原账号整理后开新会话继续（到点由服务端执行，不弹框）。
import { memo, useEffect, useState } from 'react';
import type { StopInfo } from '@cosyee/shared';
import { formatCountdown } from './format';
import './flow.css';

/** 额度重置到点后的动作 */
export type ResetAction = 'retry' | 'handoff';

export const RESET_ACTION_LABELS: Record<ResetAction, string> = {
  retry: '自动重试',
  handoff: '原账号开新会话继续',
};

export interface StopNoticeProps {
  stop: StopInfo;
  onRetryNow?: () => void;
  onRetryCancel?: () => void;
  /** 打开「交给新会话」框；不传时不显示该按钮 */
  onHandoff?: () => void;
  /** 额度等待中改「到点后」的动作；不传时不显示下拉。返回的 Promise 失败时下拉退回原值 */
  onResetAction?: (action: ResetAction) => Promise<void> | void;
  /** 选「原账号开新会话继续」时下方的说明小字，如「整理 工作账号·Opus → 新会话 工作账号·Sonnet」 */
  handoffSummary?: string | null;
  /** 当前时间（毫秒时间戳，主要用于测试固定时刻；不传时 waiting+retryAt 每秒自动刷新） */
  now?: number;
}

/** 单行化原因文本（压平换行与多余空白，省略号交给 CSS） */
function singleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export const StopNotice = memo(function StopNotice({ stop, onRetryNow, onRetryCancel, onHandoff, onResetAction, handoffSummary, now }: StopNoticeProps) {
  const needsTick = now === undefined && stop.state === 'waiting' && stop.retryAt != null;
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    if (!needsTick) return;
    setTick(Date.now());
    const timer = window.setInterval(() => setTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [needsTick, stop.retryAt]);

  // 「到点后」下拉：改动先本地生效，服务端随 stop 更新广播回来后以 stop.onReset 为准
  const serverAction: ResetAction = stop.onReset ?? 'retry';
  const [action, setAction] = useState<ResetAction>(serverAction);
  useEffect(() => setAction(serverAction), [serverAction]);
  const changeAction = (next: ResetAction) => {
    setAction(next);
    try {
      const r = onResetAction?.(next);
      if (r && typeof r.then === 'function') r.catch(() => setAction(serverAction));
    } catch {
      setAction(serverAction);
    }
  };

  const curNow = now ?? tick;
  const rawReason = stop.reason.trim();
  const reasonLine = singleLine(rawReason);
  // 额度等待且知道重置时刻：倒计时写「后重置」，后面接「到点后」下拉
  const resetPick = stop.state === 'waiting' && stop.kind === 'rate_limit' && stop.retryAt != null && !!onResetAction;

  let text = '';
  let title: string | undefined;

  if (stop.state === 'retrying') {
    if (stop.kind === 'rate_limit') {
      text = '已达额度上限 · 正在自动重试';
    } else {
      text = stop.attempts > 0 ? `正在自动重试（第 ${stop.attempts} 次）` : '正在自动重试';
    }
    title = rawReason || text;
  } else if (stop.state === 'waiting') {
    const hasRetryAt = stop.retryAt != null;
    const countdown = hasRetryAt ? formatCountdown(stop.retryAt!, curNow) : '';
    if (resetPick) {
      text = `已达额度上限 · ${countdown ? `${countdown}后重置` : '即将重置'}`;
    } else {
      const retryPart = hasRetryAt
        ? (countdown ? `${countdown}后自动重试` : '即将自动重试')
        : '等待自动重试';
      if (stop.kind === 'rate_limit') {
        text = `已达额度上限 · ${retryPart}`;
      } else {
        const nth = stop.attempts + 1;
        text = `请求异常中断 · ${retryPart}（第 ${nth} 次）`;
      }
    }
    title = rawReason || text;
  } else if (stop.state === 'gave_up') {
    text = reasonLine ? `多次自动重试失败 · ${reasonLine}` : '多次自动重试失败';
    title = rawReason || text;
  } else {
    // stopped（fatal、interrupted 或用户取消自动重试）
    text = reasonLine || (stop.kind === 'interrupted' ? '服务重启，这一轮没有执行完' : '已停止自动重试');
    title = rawReason || text;
  }

  const handoffBtn = onHandoff && (
    <button type="button" className="cz-flow__stop-btn" onClick={onHandoff}>
      交给新会话…
    </button>
  );
  const showSummary = resetPick && action === 'handoff' && !!handoffSummary;

  return (
    <div
      className={`cz-flow__stop is-${stop.state}${stop.kind === 'interrupted' ? ' is-interrupted' : ''}${resetPick ? ' has-reset' : ''}`}
      role="status"
      aria-busy={stop.state === 'retrying' || undefined}
    >
      <span className="cz-flow__stop-dot" aria-hidden />
      <span className="cz-flow__stop-text" title={title}>
        {text}
      </span>
      {resetPick && (
        <label className="cz-flow__stop-reset">
          <span className="cz-flow__stop-reset-label">到点后</span>
          <select
            className="ui-select ui-select--sm cz-flow__stop-select"
            aria-label="额度重置到点后"
            value={action}
            onChange={(e) => changeAction(e.target.value as ResetAction)}
          >
            {(Object.keys(RESET_ACTION_LABELS) as ResetAction[]).map((k) => (
              <option key={k} value={k}>{RESET_ACTION_LABELS[k]}</option>
            ))}
          </select>
        </label>
      )}
      {stop.state !== 'retrying' && (
        <span className="cz-flow__stop-actions">
          {stop.state === 'waiting' ? (
            <>
              {onRetryNow && (
                <button type="button" className="cz-flow__stop-btn cz-flow__stop-btn--primary" onClick={onRetryNow}>
                  立即重试
                </button>
              )}
              {handoffBtn}
              {onRetryCancel && (
                <button type="button" className="cz-flow__stop-btn" onClick={onRetryCancel}>
                  取消
                </button>
              )}
            </>
          ) : (
            <>
              {onRetryNow && (
                <button type="button" className="cz-flow__stop-btn cz-flow__stop-btn--primary" onClick={onRetryNow}>
                  重试
                </button>
              )}
              {handoffBtn}
            </>
          )}
        </span>
      )}
      {showSummary && <span className="cz-flow__stop-sub">{handoffSummary}</span>}
    </div>
  );
});
