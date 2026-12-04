// 会话切换执行账号时，对话末尾的提示条：等待安全点时显示「等待安全点，切到 B…」+ 取消 / 强制停止并切换；
// 切换失败时显示原因。外观复用停止提示条（.cz-flow__stop）。
import { memo, useState } from 'react';
import './flow.css';

export interface AccountSwitchNoticeProps {
  state: 'waiting' | 'failed' | 'auto-done';
  /** 目标账号显示名 */
  to: string;
  /** 会话在等安全点时所处阶段：tool-running / generating 等 */
  /** 额度用尽后服务端自动换号（waiting 状态下文案改为「额度用尽，正在自动切换到 X」） */
  auto?: boolean;
  phase?: string | null;
  error?: string | null;
  onCancel?: () => void;
  onForce?: () => void;
  onDismiss?: () => void;
}

const PHASE_TEXT: Record<string, string> = {
  'tool-running': '等这次工具调用结束',
  generating: '等这段回复结束',
};

export const AccountSwitchNotice = memo(function AccountSwitchNotice({ state, to, auto, phase, error, onCancel, onForce, onDismiss }: AccountSwitchNoticeProps) {
  const [forcing, setForcing] = useState(false);
  if (state === 'failed') {
    const text = `切换到 ${to} 失败${error ? ` · ${error.replace(/\s+/g, ' ').trim()}` : ''}`;
    return (
      <div className="cz-flow__stop is-switch-failed" role="status">
        <span className="cz-flow__stop-dot" aria-hidden />
        <span className="cz-flow__stop-text" title={text}>{text}</span>
        {onDismiss && (
          <span className="cz-flow__stop-actions">
            <button type="button" className="cz-flow__stop-btn" onClick={onDismiss}>知道了</button>
          </span>
        )}
      </div>
    );
  }
  if (state === 'auto-done') {
    const text = `额度用尽，已自动切换到 ${to}`;
    return (
      <div className="cz-flow__stop is-switching" role="status">
        <span className="cz-flow__stop-dot" aria-hidden />
        <span className="cz-flow__stop-text" title={text}>{text}</span>
        {onDismiss && (
          <span className="cz-flow__stop-actions">
            <button type="button" className="cz-flow__stop-btn" onClick={onDismiss}>知道了</button>
          </span>
        )}
      </div>
    );
  }
  const wait = (phase && PHASE_TEXT[phase]) || '等待安全点';
  const text = forcing
    ? `正在停止，切到 ${to}…`
    : auto
      ? `额度用尽，${wait}，然后自动切换到 ${to}…`
      : `${wait}，然后切到 ${to}…`;
  return (
    <div className="cz-flow__stop is-switching" role="status" aria-busy>
      <span className="cz-flow__stop-dot" aria-hidden />
      <span className="cz-flow__stop-text" title={`${text}（期间发的消息会先暂存，切换后发出）`}>{text}</span>
      {!forcing && (
        <span className="cz-flow__stop-actions">
          {onCancel && <button type="button" className="cz-flow__stop-btn" onClick={onCancel}>取消</button>}
          {onForce && (
            <button
              type="button"
              className="cz-flow__stop-btn cz-flow__stop-btn--primary"
              title="立即中断当前这一步并切换，可能要重做被中断的工具调用"
              onClick={() => { setForcing(true); onForce(); }}
            >
              强制停止并切换
            </button>
          )}
        </span>
      )}
    </div>
  );
});
