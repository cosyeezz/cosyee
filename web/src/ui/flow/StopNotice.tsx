// 出错轮下方的停止提示条：显示自动重试倒计时 / 进行态 / 失败或停止原因，以及立即重试 / 取消按钮。
import { memo, useEffect, useState } from 'react';
import type { StopInfo } from '@cosyee/shared';
import { formatCountdown } from './format';
import './flow.css';

export interface StopNoticeProps {
  stop: StopInfo;
  onRetryNow?: () => void;
  onRetryCancel?: () => void;
  /** 额度用尽时一键换到别的账号继续：按钮文字如「切到 工作账号 继续（余 66%）」 */
  switchAccount?: { label: string; onClick: () => void } | null;
  /** 当前时间（毫秒时间戳，主要用于测试固定时刻；不传时 waiting+retryAt 每秒自动刷新） */
  now?: number;
}

/** 单行化原因文本（压平换行与多余空白，省略号交给 CSS） */
function singleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export const StopNotice = memo(function StopNotice({ stop, onRetryNow, onRetryCancel, switchAccount, now }: StopNoticeProps) {
  const needsTick = now === undefined && stop.state === 'waiting' && stop.retryAt != null;
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    if (!needsTick) return;
    setTick(Date.now());
    const timer = window.setInterval(() => setTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [needsTick, stop.retryAt]);

  const curNow = now ?? tick;
  const rawReason = stop.reason.trim();
  const reasonLine = singleLine(rawReason);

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
    const retryPart = hasRetryAt
      ? (countdown ? `${countdown}后自动重试` : '即将自动重试')
      : '等待自动重试';
    if (stop.kind === 'rate_limit') {
      text = `已达额度上限 · ${retryPart}`;
    } else {
      const nth = stop.attempts + 1;
      text = `请求异常中断 · ${retryPart}（第 ${nth} 次）`;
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

  const showSwitch = !!switchAccount && stop.kind === 'rate_limit';
  // 有「切到别的账号继续」时它是主操作，重试降为普通按钮
  const retryCls = `cz-flow__stop-btn${showSwitch ? '' : ' cz-flow__stop-btn--primary'}`;

  return (
    <div
      className={`cz-flow__stop is-${stop.state}${stop.kind === 'interrupted' ? ' is-interrupted' : ''}`}
      role="status"
      aria-busy={stop.state === 'retrying' || undefined}
    >
      <span className="cz-flow__stop-dot" aria-hidden />
      <span className="cz-flow__stop-text" title={title}>
        {text}
      </span>
      {stop.state !== 'retrying' && (
        <span className="cz-flow__stop-actions">
          {showSwitch && (
            <button type="button" className="cz-flow__stop-btn cz-flow__stop-btn--primary cz-flow__stop-btn--switch" onClick={switchAccount!.onClick} title={switchAccount!.label}>
              {switchAccount!.label}
            </button>
          )}
          {stop.state === 'waiting' ? (
            <>
              {onRetryNow && (
                <button type="button" className={retryCls} onClick={onRetryNow}>
                  立即重试
                </button>
              )}
              {onRetryCancel && (
                <button type="button" className="cz-flow__stop-btn" onClick={onRetryCancel}>
                  取消
                </button>
              )}
            </>
          ) : (
            onRetryNow && (
              <button type="button" className={retryCls} onClick={onRetryNow}>
                重试
              </button>
            )
          )}
        </span>
      )}
    </div>
  );
});
