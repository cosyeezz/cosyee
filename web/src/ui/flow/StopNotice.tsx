// 出错轮下方的停止提示条：显示自动重试倒计时 / 进行态 / 失败或停止原因。
// 能交接时（传了 onHandoff + onHandoffNow）额度等待与已停止用同一套操作：下拉选「重试 / 切换账号执行 / 整理到新会话执行」+「立即执行」，
// 选整理到新会话执行时多出「设置」（打开交接设置）；额度等待倒计时时下拉前写「到点后」，到点由服务端按所选执行，不弹框。
import { memo, useEffect, useState } from 'react';
import type { StopInfo } from '@cosyee/shared';
import { formatCountdown } from './format';
import { Select } from '../kit';
import './flow.css';

/** 额度重置到点后的动作 */
export type ResetAction = 'retry' | 'handoff' | 'switch';

export const RESET_ACTION_LABELS: Record<ResetAction, string> = {
  retry: '自动重试',
  switch: '切换账号执行',
  handoff: '整理到新会话执行',
};

export interface StopNoticeProps {
  stop: StopInfo;
  onRetryNow?: () => void;
  onRetryCancel?: () => void;
  /** 打开交接设置（「设置」按钮）；与 onHandoffNow 都传时出现「重试 / 整理到新会话执行」下拉 */
  onHandoff?: () => void;
  /** 按交接设置立即整理到新会话执行；失败时 reject，原因显示在提示条里 */
  onHandoffNow?: () => Promise<void> | void;
  /** 打开切换账号框（传了才在下拉里出现「切换账号执行」） */
  onSwitchNow?: () => void;
  /** 额度等待中改「到点后」的动作；不传时不显示下拉。返回的 Promise 失败时下拉退回原值 */
  onResetAction?: (action: ResetAction) => Promise<void> | void;
  /** 选「整理到新会话执行」时下方的说明小字，如「整理 工作账号·Opus → 新会话 工作账号·Sonnet」 */
  handoffSummary?: string | null;
  /** 选「切换账号执行」时下方的说明小字，如「切换 个人 Pro·Sonnet 4.6」 */
  switchSummary?: string | null;
  /** 当前时间（毫秒时间戳，主要用于测试固定时刻；不传时 waiting+retryAt 每秒自动刷新） */
  now?: number;
}

/** 单行化原因文本（压平换行与多余空白，省略号交给 CSS） */
function singleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export const StopNotice = memo(function StopNotice({ stop, onRetryNow, onRetryCancel, onHandoff, onHandoffNow, onSwitchNow, onResetAction, handoffSummary, switchSummary, now }: StopNoticeProps) {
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
  // 能交接时的统一操作：下拉 +「立即执行」+（选整理时）「设置」
  const pick = !!onHandoff && !!onHandoffNow && stop.state !== 'retrying';
  // 额度等待且知道重置时刻：倒计时写「后重置」，下拉前写「到点后」，所选动作存到服务端
  const resetPick = pick && stop.state === 'waiting' && stop.kind === 'rate_limit' && stop.retryAt != null && !!onResetAction;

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

  // 不在「到点后」时下拉只在本地生效
  const [localAction, setLocalAction] = useState<ResetAction>('retry');
  const cur: ResetAction = resetPick ? action : localAction;
  const canSwitch = !!onSwitchNow;
  // 手动选「切换账号执行」：选中即打开切换账号框（到点场景只记动作，到点由服务端自动切）
  const setLocal = (next: ResetAction) => {
    setLocalAction(next);
    if (next === 'switch') onSwitchNow?.();
  };
  const pickAction = resetPick ? changeAction : setLocal;
  const options = [
    { value: 'retry' as const, label: resetPick ? RESET_ACTION_LABELS.retry : '重试' },
    ...(canSwitch ? [{ value: 'switch' as const, label: RESET_ACTION_LABELS.switch }] : []),
    { value: 'handoff' as const, label: RESET_ACTION_LABELS.handoff },
  ];
  const [runBusy, setRunBusy] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const runNow = async () => {
    if (cur === 'retry') {
      onRetryNow?.();
      return;
    }
    if (cur === 'switch') {
      onSwitchNow?.();
      return;
    }
    if (runBusy) return;
    setRunBusy(true);
    setRunError(null);
    try {
      await onHandoffNow?.();
    } catch (e) {
      setRunError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunBusy(false);
    }
  };
  const subText = pick ? (cur === 'handoff' ? handoffSummary : cur === 'switch' ? switchSummary : null) : null;

  return (
    <div
      className={`cz-flow__stop is-${stop.state}${stop.kind === 'interrupted' ? ' is-interrupted' : ''}${resetPick ? ' has-reset' : ''}`}
      role="status"
      aria-busy={stop.state === 'retrying' || runBusy || undefined}
    >
      <span className="cz-flow__stop-dot" aria-hidden />
      <span className="cz-flow__stop-text" title={title}>
        {text}
      </span>
      {pick && (
        <span className="cz-flow__stop-reset">
          {resetPick && <span className="cz-flow__stop-reset-label">到点后</span>}
          <Select
            size="sm"
            className="cz-flow__stop-select"
            aria-label={resetPick ? '额度重置到点后' : '接下来怎么做'}
            value={cur}
            disabled={runBusy}
            options={options}
            onValueChange={pickAction}
          />
        </span>
      )}
      {stop.state !== 'retrying' && (
        <span className="cz-flow__stop-actions">
          {pick ? (
            <>
              <button
                type="button"
                className="cz-flow__stop-btn cz-flow__stop-btn--primary"
                disabled={runBusy || (cur === 'retry' && !onRetryNow) || (cur === 'switch' && !onSwitchNow)}
                onClick={() => void runNow()}
              >
                {runBusy ? '正在交接…' : cur === 'switch' && !resetPick ? '切换账号…' : '立即执行'}
              </button>
              {cur === 'handoff' && (
                <button type="button" className="cz-flow__stop-btn" onClick={onHandoff} disabled={runBusy}>
                  设置
                </button>
              )}
              {stop.state === 'waiting' && onRetryCancel && (
                <button type="button" className="cz-flow__stop-btn" onClick={onRetryCancel} disabled={runBusy}>
                  取消
                </button>
              )}
            </>
          ) : stop.state === 'waiting' ? (
            <>
              {onRetryNow && (
                <button type="button" className="cz-flow__stop-btn cz-flow__stop-btn--primary" onClick={onRetryNow}>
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
              <button type="button" className="cz-flow__stop-btn cz-flow__stop-btn--primary" onClick={onRetryNow}>
                重试
              </button>
            )
          )}
        </span>
      )}
      {subText && <span className="cz-flow__stop-sub">{subText}</span>}
      {runError && <span className="cz-flow__stop-sub cz-flow__stop-sub--error" role="alert">{runError}</span>}
    </div>
  );
});
