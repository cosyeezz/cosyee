// 服务重启中横幅：draining 阶段显示准备重启与剩余倒计时，drained 阶段提示即将重启。
// 通过 usePresence 保持退场动效，退场期间保留上一份激活文案避免闪烁。
import { useEffect, useRef, useState } from 'react';
import type { DrainStateView } from '@cosyee/shared';
import { remainingDrainSeconds } from '../../core/drain';
import { leavingProps, usePresence } from '../motion/usePresence';
import './DrainBanner.css';

export interface DrainBannerProps {
  state: DrainStateView;
  /** 断线后由断线重连提示接管，设为 true 立即隐藏 */
  hidden?: boolean;
  /** 调试页内联展示（不绝对定位） */
  inline?: boolean;
}

export function DrainBanner({ state, hidden = false, inline = false }: DrainBannerProps) {
  const active = !hidden && state.active && state.phase !== 'idle';
  const ref = useRef<HTMLDivElement>(null);
  const { mounted, leaving } = usePresence(active, ref, 180);

  // 退场期间保留最后一份激活状态，避免文字在淡出途中跳空
  const [shown, setShown] = useState<DrainStateView>(state);
  if (active && shown !== state) setShown(state);

  const hasCountdown = active && state.phase === 'draining' && typeof state.deadlineAt === 'number';
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!hasCountdown) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasCountdown, state.deadlineAt]);

  if (!mounted) return null;

  const display = active ? state : shown;
  const isDrained = display.phase === 'drained';
  const remain = remainingDrainSeconds(display, now);
  const text = isDrained
    ? '即将重启，稍后自动恢复'
    : '正在准备重启：等待进行中的任务停到安全点…';

  return (
    <div
      ref={ref}
      className={`cz-drain ${inline ? 'cz-drain--inline' : 'cz-drain--floating'}${isDrained ? ' cz-drain--drained' : ''}${leaving ? ' is-leaving' : ''}`}
      role="status"
      aria-live="polite"
      data-drain-phase={display.phase}
      {...leavingProps(leaving)}
    >
      <span className="cz-drain__lead" aria-hidden="true">
        {isDrained ? <span className="cz-drain__beacon" /> : <span className="cz-drain__spinner" />}
      </span>
      <span className="cz-drain__text">{text}</span>
      {!isDrained && remain !== null && (
        <span className="cz-drain__countdown" aria-label={`剩余 ${remain} 秒`}>
          剩余 {remain}s
        </span>
      )}
    </div>
  );
}
