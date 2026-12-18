// 交接进度跟随原会话的订阅快照。倒计时只做展示，取消和超时都等服务端更新状态。
import { memo, useEffect, useRef, useState } from 'react';
import type { HandoffProgress } from '@cosyee/shared';
import { formatCountdown } from './format';
import './flow.css';

interface Props {
  info: HandoffProgress;
  onCancel: () => Promise<{ cancelled: boolean }>;
  onOpen?: (id: string) => void;
}

function Countdown({ deadline }: { deadline: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (deadline <= Date.now()) return;
    const timer = setInterval(() => {
      const time = Date.now();
      setNow(time);
      if (time >= deadline) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [deadline]);
  return <span role="timer"> · {formatCountdown(deadline, now) || '0 秒'}</span>;
}

export const HandoffNotice = memo(function HandoffNotice({ info, onCancel, onOpen }: Props) {
  const { state, remaining, deadlineAt, newSessionId } = info;
  const [dismissed, setDismissed] = useState(false);
  const cancelling = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (state !== 'cancelled') return;
    const timer = setTimeout(() => setDismissed(true), 3000);
    return () => clearTimeout(timer);
  }, [state]);
  if (dismissed) return null;

  const cancel = async () => {
    if (cancelling.current) return;
    cancelling.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await onCancel();
      if (!result.cancelled) throw new Error('当前交接已不在收尾阶段');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      cancelling.current = false;
      setBusy(false);
    }
  };
  const wrapping = state === 'wrapping';
  const finished = state === 'done' || state === 'failed';
  const tone = state === 'failed' ? 'is-switch-failed'
    : wrapping || state === 'preparing' ? 'is-switching' : 'is-finished';
  const text = wrapping
    ? remaining === 0 ? '正在等待主会话结束本轮' : remaining == null ? '正在等待子代理收尾' : `还剩 ${remaining} 个子代理待收尾`
    : state === 'preparing' ? '正在整理交接说明…'
    : state === 'failed' ? `交接失败${info.error ? ' · ' + info.error : ''}`
    : state === 'done' ? '已交给新会话' : '已取消交接，已发出的收尾消息无法撤回';
  return (
    <div className={`cz-flow__stop is-handoff ${tone}`} role="status">
      <span className="cz-flow__stop-dot" aria-hidden />
      <span className="cz-flow__stop-text">
        {text}
        {wrapping && deadlineAt != null && <Countdown key={deadlineAt} deadline={deadlineAt} />}
      </span>
      {(wrapping || finished) && (
        <span className="cz-flow__stop-actions">
          {wrapping && (
            <button type="button" className="cz-flow__stop-btn" disabled={busy} onClick={cancel}>
              {busy ? '取消中…' : '取消交接'}
            </button>
          )}
          {state === 'done' && newSessionId && onOpen && (
            <button type="button" className="cz-flow__stop-btn cz-flow__stop-btn--primary" onClick={() => onOpen(newSessionId)}>打开新会话</button>
          )}
          {finished && <button type="button" className="cz-flow__stop-btn" onClick={() => setDismissed(true)}>知道了</button>}
        </span>
      )}
      {wrapping && error && <span className="cz-flow__stop-sub cz-flow__stop-sub--error" role="alert">取消失败，{error}</span>}
    </div>
  );
});
