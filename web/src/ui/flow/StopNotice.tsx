// 出错轮下方的停止提示条：显示自动重试倒计时 / 进行态 / 失败或停止原因。
// 能交接时（传了 onHandoff + onHandoffNow）用下拉选动作 +「立即执行」，额度等待时还可借其它账号压缩。
// 选「交给新会话」时多出「设置」（只配置新会话）；额度等待倒计时时下拉前写「到点后」，到点由服务端按所选执行，不弹框。
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { CompactTarget, StopInfo, StopResetAction } from '@cosyee/shared';
import { formatCountdown } from './format';
import { Select } from '../kit';
import { needsNetwork } from '../network/open';
import { openSetup, SETUP_ACTION } from '../setup/open';
import './flow.css';

/** 额度重置到点后的动作 */
export type ResetAction = StopResetAction;

export const RESET_ACTION_LABELS: Record<ResetAction, string> = {
  retry: '自动重试',
  switch: '切换账号执行',
  handoff: '交给新会话',
  compact: '压缩后继续执行',
};

export interface CompactChoice {
  target: CompactTarget;
  label: string;
}

function compactValue({ account, model }: CompactTarget) {
  return JSON.stringify([account, model]);
}

export type DeliveryAction = 'resend' | 'discard';

/** 点过处置后的防连点时长；没处理成时提示条还在，到时可再点 */
const RESOLVE_HOLD_MS = 3000;

export interface StopNoticeProps {
  stop: StopInfo;
  /** 处置查不清是否送达的消息；stop.undelivered 有值时只显示「重新发送 / 放弃」 */
  onResolveDelivery?: (messageId: string, action: DeliveryAction) => void;
  onRetryNow?: () => void;
  onRetryCancel?: () => void;
  /** 打开交接设置（「设置」按钮）；与 onHandoffNow 都传时出现「重试 / 交给新会话」下拉 */
  onHandoff?: () => void;
  /** 按目标设置立即交给新会话执行；失败时 reject，原因显示在提示条里 */
  onHandoffNow?: () => Promise<void> | void;
  handoffLoading?: boolean;
  onRetryPrefs?: () => void;
  /** 打开切换账号框（传了才在下拉里出现「切换账号执行」） */
  onSwitchNow?: () => void;
  compactAccounts?: readonly { account: string; label: string }[];
  compactChoices?: readonly CompactChoice[];
  compactModelState?: { account: string; status: 'loading' | 'failed' | 'ready' };
  onNeedCompactModels?: (account: string) => void;
  onCompactNow?: (target: CompactTarget) => void;
  /** 额度等待中改「到点后」的动作；不传时不显示下拉。返回的 Promise 失败时下拉退回原值 */
  onResetAction?: (action: ResetAction, compact?: CompactTarget) => Promise<void> | void;
  /** 选「交给新会话」时下方的目标摘要，如「新会话 工作账号·Sonnet」 */
  handoffSummary?: string | null;
  /** 选「切换账号执行」时下方的说明小字，如「切换 个人 Pro·Sonnet 4.6」 */
  switchSummary?: string | null;
  /** 去给会话账号选网络；只用于没有 setup 的旧记录，且停止原因是没选网络 */
  onChooseNetwork?: () => void;
  /** 当前时间（毫秒时间戳，主要用于测试固定时刻；不传时 waiting+retryAt 每秒自动刷新） */
  now?: number;
}

/** 单行化原因文本（压平换行与多余空白，省略号交给 CSS） */
function singleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export const StopNotice = memo(function StopNotice({ stop, onResolveDelivery, onRetryNow, onRetryCancel, onHandoff, onHandoffNow, handoffLoading, onRetryPrefs, onSwitchNow, compactAccounts, compactChoices, compactModelState, onNeedCompactModels, onCompactNow, onResetAction, handoffSummary, switchSummary, onChooseNetwork, now }: StopNoticeProps) {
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
  // 能交接时的统一操作：下拉 +「立即执行」+（选交接时）「设置」
  const inProgress = stop.state === 'retrying' || stop.state === 'compacting';
  const pick = !!onHandoff && !!onHandoffNow && !inProgress && !stop.undelivered;
  // 额度等待且知道重置时刻：倒计时写「后重置」，下拉前写「到点后」，所选动作存到服务端
  const resetPick = pick && stop.state === 'waiting' && stop.kind === 'rate_limit' && stop.retryAt != null && !!onResetAction;

  // 缺配置时重试也不会成功，主按钮让给补齐那一项的入口
  const setup = stop.undelivered ? undefined : stop.setup;
  const fix = setup ? () => openSetup(setup)
    : !stop.undelivered && needsNetwork(rawReason) ? onChooseNetwork : undefined;
  const lead = `cz-flow__stop-btn${fix ? '' : ' cz-flow__stop-btn--primary'}`;

  const concurrency = stop.kind === 'concurrency' ? '当前账号并发已达上限' : '';
  let text = '';
  let title: string | undefined;

  if (stop.state === 'compacting') {
    text = '正在压缩并切回原账号…';
  } else if (stop.state === 'retrying') {
    if (stop.kind === 'rate_limit') {
      text = '已达额度上限 · 正在自动重试';
    } else {
      const progress = stop.attempts > 0 ? `正在自动重试（第 ${stop.attempts} 次）` : '正在自动重试';
      text = concurrency ? `${concurrency} · ${progress}` : progress;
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
        text = `${concurrency || '请求异常中断'} · ${retryPart}（第 ${nth} 次）`;
      }
    }
    title = rawReason || text;
  } else if (concurrency) {
    text = `${concurrency} · ${stop.state === 'gave_up' ? '自动重试次数已用完' : '已取消自动重试'}`;
    title = rawReason || text;
  } else if (stop.state === 'gave_up') {
    text = reasonLine ? `多次自动重试失败 · ${reasonLine}` : '多次自动重试失败';
    title = rawReason || text;
  } else {
    // stopped（fatal、interrupted 或用户取消自动重试）
    text = reasonLine || (stop.kind === 'interrupted' ? '服务重启，这一轮没有执行完' : '已停止自动重试');
    title = rawReason || text;
  }

  // 动作和目标一起预选、一起回退。新 stop 广播到达后，直接以服务端记录为准。
  const [edit, setEdit] = useState<{ stop: StopInfo; action: ResetAction; target?: CompactTarget; account?: string }>();
  const intent = useRef<{ stop: StopInfo; account: string }>();
  const local = edit?.stop === stop ? edit : undefined;
  const cur = local?.action ?? (resetPick ? stop.onReset ?? 'retry' : 'retry');
  const target = local ? local.target : stop.onResetCompact;
  const accountOptions = useMemo(() => compactAccounts?.map(a => ({ value: a.account, label: a.label })) ?? [], [compactAccounts]);
  const wanted = local?.account ?? target?.account ?? stop.onResetCompact?.account;
  const account = accountOptions.find(a => a.value === wanted)?.value ?? accountOptions[0]?.value;
  const status = compactModelState?.account === account ? compactModelState?.status : undefined;
  const compactOptions = useMemo(() => compactChoices?.filter(c => c.target.account === account)
    .map(c => ({ ...c, value: compactValue(c.target) })) ?? [], [account, compactChoices]);
  const placeholder = status === 'loading' ? '正在加载模型…'
    : status === 'failed' ? '读取失败，展开重试'
      : compactOptions.length ? '请选择压缩模型'
        : status === 'ready' || !account ? '该账号暂无可用模型' : '展开加载模型';
  // 已保存的目标可能尚未加载或已失效，不能静默换成另一个账号。
  const selected = target && compactOptions.find(o => o.target.account === target.account && o.target.model === target.model);
  const pendingCompact = resetPick && cur === 'compact' && !!local && local.action === 'compact' && !local.target;
  const [saving, setSaving] = useState(false);
  const [runBusy, setRunBusy] = useState(false);
  const [error, setError] = useState(stop.error);
  useEffect(() => setError(stop.error), [stop.error, stop.at, stop.state]);
  const changeAction = async (action: ResetAction, target?: CompactTarget) => {
    intent.current = undefined;
    if (action === 'compact' && !target) {
      setError('请选择可用的压缩模型');
      return;
    }
    setError(undefined);
    setEdit({ stop, action, target });
    if (!resetPick) {
      if (action === 'switch') onSwitchNow?.();
      return;
    }
    setSaving(true);
    try {
      await (target ? onResetAction(action, target) : onResetAction(action));
    } catch {
      setEdit(prev => prev?.stop === stop ? undefined : prev);
    } finally {
      setSaving(false);
    }
  };
  const chooseAccount = (id: string) => {
    setError(undefined);
    intent.current = { stop, account: id };
    setEdit({ stop, action: 'compact', account: id });
    onNeedCompactModels?.(id);
  };
  // 只消费一次显式选择意图。挂载、服务端广播或单独展开模型都不会改写到点动作。
  useEffect(() => {
    const pending = intent.current;
    if (!pending) return;
    if (!resetPick || pending.stop !== stop || pending.account !== account || local?.account !== account) {
      intent.current = undefined;
      return;
    }
    if (!compactOptions.length || status === 'loading' || status === 'failed') return;
    const saved = compactOptions.find(c => c.value === (stop.onResetCompact && compactValue(stop.onResetCompact)));
    void changeAction('compact', (saved ?? compactOptions[0]!).target);
  });
  const options = [
    { value: 'retry' as const, label: resetPick ? RESET_ACTION_LABELS.retry : '重试' },
    ...(onSwitchNow ? [{ value: 'switch' as const, label: RESET_ACTION_LABELS.switch }] : []),
    { value: 'handoff' as const, label: RESET_ACTION_LABELS.handoff },
    ...(resetPick && accountOptions.length ? [{ value: 'compact' as const, label: RESET_ACTION_LABELS.compact }] : []),
  ];
  const runNow = async () => {
    if (cur === 'compact') {
      if (!selected) setError('请选择可用的压缩模型');
      else onCompactNow?.(selected.target);
      return;
    }
    if (cur === 'retry') {
      onRetryNow?.();
      return;
    }
    if (cur === 'switch') {
      onSwitchNow?.();
      return;
    }
    if (runBusy || handoffLoading) return;
    if (onRetryPrefs) return onRetryPrefs();
    setRunBusy(true);
    try {
      await onHandoffNow?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunBusy(false);
    }
  };
  const [resolved, setResolved] = useState<StopInfo>();
  useEffect(() => {
    if (!resolved) return;
    const timer = window.setTimeout(() => setResolved(undefined), RESOLVE_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [resolved]);
  const resolving = resolved === stop;
  const resolve = (action: DeliveryAction) => {
    if (resolving || !stop.undelivered) return;
    setResolved(stop);
    onResolveDelivery?.(stop.undelivered, action);
  };
  const subText = pick ? (cur === 'handoff' ? handoffSummary : cur === 'switch' ? switchSummary : null) : null;

  return (
    <div
      className={`cz-flow__stop is-${stop.state}${stop.kind === 'interrupted' ? ' is-interrupted' : ''}${resetPick ? ' has-reset' : ''}${stop.undelivered ? ' is-undelivered' : ''}`}
      role="status"
      aria-busy={inProgress || runBusy || saving || resolving || undefined}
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
            placeholder={RESET_ACTION_LABELS[cur]}
            disabled={runBusy || saving}
            options={options}
            onValueChange={action => action === 'compact' && account ? chooseAccount(account) : void changeAction(action)}
          />
        </span>
      )}
      {resetPick && cur === 'compact' && account && (
        <span className="cz-flow__stop-reset">
          <span className="cz-flow__stop-reset-label">压缩账号</span>
          <Select
            size="sm"
            className="cz-flow__stop-select"
            aria-label="压缩账号"
            value={account}
            options={accountOptions}
            disabled={saving}
            onValueChange={chooseAccount}
          />
        </span>
      )}
      {pick && cur === 'compact' && pendingCompact && (
        <span className="cz-flow__stop-sub" role="status">选择模型后生效，当前仍按原设置执行</span>
      )}
      {pick && cur === 'compact' && status === 'failed' && (
        <span className="cz-flow__stop-sub" role="status">读取失败，展开重试</span>
      )}
      {pick && cur === 'compact' && (
        <span className="cz-flow__stop-reset">
          <span className="cz-flow__stop-reset-label">压缩模型</span>
          <Select
            size="sm"
            className="cz-flow__stop-select"
            aria-label="压缩模型"
            value={selected?.value ?? ''}
            placeholder={placeholder}
            disabled={saving || !account || (!compactOptions.length && !onNeedCompactModels)}
            onOpenChange={open => { if (open && account && status !== 'loading') onNeedCompactModels?.(account); }}
            options={compactOptions.length ? compactOptions : [{ value: 'status', label: placeholder, disabled: true }]}
            onValueChange={value => void changeAction('compact', compactOptions.find(o => o.value === value)?.target)}
          />
        </span>
      )}
      {!inProgress && (
        <span className="cz-flow__stop-actions" onClickCapture={() => setError(undefined)}>
          {fix && (
            <button type="button" className="cz-flow__stop-btn cz-flow__stop-btn--primary" onClick={fix}>{SETUP_ACTION[setup?.need ?? 'network']}</button>
          )}
          {stop.undelivered ? (
            onResolveDelivery && (
              <>
                <button
                  type="button"
                  className="cz-flow__stop-btn cz-flow__stop-btn--primary"
                  title="如果上次其实已送达，这条消息会执行两遍"
                  disabled={resolving}
                  onClick={() => resolve('resend')}
                >
                  重新发送
                </button>
                <button type="button" className="cz-flow__stop-btn" title="不再发送这条消息，继续后面的排队消息" disabled={resolving} onClick={() => resolve('discard')}>
                  放弃
                </button>
              </>
            )
          ) : pick ? (
            <>
              <button
                type="button"
                className={lead}
                disabled={runBusy || saving || (cur === 'handoff' && handoffLoading) || (cur === 'retry' && !onRetryNow) || (cur === 'switch' && !onSwitchNow) || (cur === 'compact' && !onCompactNow)}
                onClick={() => void runNow()}
              >
                {runBusy ? '正在交接…' : cur === 'handoff' && onRetryPrefs ? '重试读取' : cur === 'switch' && !resetPick ? '切换账号…' : '立即执行'}
              </button>
              {cur === 'handoff' && (
                <button type="button" className="cz-flow__stop-btn" onClick={onHandoff} disabled={runBusy}>
                  设置
                </button>
              )}
              {stop.state === 'waiting' && onRetryCancel && (
                <button type="button" className="cz-flow__stop-btn" onClick={onRetryCancel} disabled={runBusy || saving}>
                  取消
                </button>
              )}
            </>
          ) : stop.state === 'waiting' ? (
            <>
              {onRetryNow && (
                <button type="button" className={lead} onClick={onRetryNow}>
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
              <button type="button" className={lead} onClick={onRetryNow}>
                重试
              </button>
            )
          )}
        </span>
      )}
      {subText && <span className="cz-flow__stop-sub">{subText}</span>}
      {error && <span className="cz-flow__stop-sub cz-flow__stop-sub--error" role="alert">{error}</span>}
    </div>
  );
});
