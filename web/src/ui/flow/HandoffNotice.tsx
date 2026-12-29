// 交接进度和取消结果跟随原会话的订阅快照。
import { memo, useEffect, useRef, useState } from 'react';
import type { HandoffProgress } from '@cosyee/shared';
import './flow.css';

interface Props {
  info: HandoffProgress;
  onCancel: () => Promise<{ cancelled: boolean }>;
  onOpen?: (id: string) => void;
  onDismiss?: () => Promise<unknown>;
}

export function handoffWaitText(remaining?: number) {
  return remaining === 0 ? '等待主会话到达安全点'
    : remaining == null ? '等待主会话和子代理就绪' : `等待 ${remaining} 个子代理完成`;
}

export const HandoffNotice = memo(function HandoffNotice({ info, onCancel, onOpen, onDismiss }: Props) {
  const { state, remaining, newSessionId } = info;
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

  const dismiss = async () => {
    setDismissed(true);
    if (state !== 'failed') return;
    try { await onDismiss?.(); }
    catch (e) {
      setDismissed(false);
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const cancel = async () => {
    if (cancelling.current) return;
    cancelling.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await onCancel();
      if (!result.cancelled) throw new Error('当前交接已不在等待阶段');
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
    ? handoffWaitText(remaining)
    : state === 'preparing' ? '正在整理交接说明…'
    : state === 'failed' ? `交接失败${info.error ? ' · ' + info.error : ''}`
    : state === 'done' ? '已交给新会话' : '已取消交接';
  return (
    <div className={`cz-flow__stop is-handoff ${tone}`} role="status">
      <span className="cz-flow__stop-dot" aria-hidden />
      <span className="cz-flow__stop-text">{text}</span>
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
          {finished && <button type="button" className="cz-flow__stop-btn" onClick={dismiss}>知道了</button>}
        </span>
      )}
      {error && <span className="cz-flow__stop-sub cz-flow__stop-sub--error" role="alert">{wrapping ? '取消失败' : '未能关闭提示'}，{error}</span>}
    </div>
  );
});
