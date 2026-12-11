// 2FA / TOTP 倒计时环：用 rAF 直接更新 stroke-dashoffset，避免整面板每秒 60 次重渲染。
// inline 时数字写在环右侧（顶栏总倒计时等横向胶囊场景用）。
import { useEffect, useRef, useState } from 'react';
import { totpRemaining } from '../../core/twofa/totp';
import './CountdownRing.css';

const RING_R = 9.5;
const RING_C = 2 * Math.PI * RING_R;
const STD_PERIOD = 30;

export interface CountdownRingProps {
  period: number;
  fixedNowMs?: number;
  size?: number;
  inline?: boolean;
}

export function CountdownRing({
  period,
  fixedNowMs,
  size = 22,
  inline = false,
}: CountdownRingProps) {
  const circleRef = useRef<SVGCircleElement>(null);
  const p = period > 0 ? period : STD_PERIOD;
  const initial = totpRemaining(p, fixedNowMs ?? Date.now());
  const [remaining, setRemaining] = useState(initial.remaining);

  useEffect(() => {
    if (fixedNowMs !== undefined) {
      const r = totpRemaining(p, fixedNowMs);
      setRemaining(r.remaining);
      if (circleRef.current) {
        circleRef.current.style.strokeDashoffset = String(RING_C * (1 - r.progress));
      }
      return;
    }
    let rafId = 0;
    let lastSec = -1;
    const tick = () => {
      const r = totpRemaining(p, Date.now());
      if (circleRef.current) {
        circleRef.current.style.strokeDashoffset = String(RING_C * (1 - r.progress));
      }
      if (r.remaining !== lastSec) {
        lastSec = r.remaining;
        setRemaining(r.remaining);
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [p, fixedNowMs]);

  const warn = remaining <= 5;
  const initialOffset = RING_C * (1 - initial.progress);

  return (
    <span
      className={`cz-2fa-ring${inline ? ' is-inline' : ''}${warn ? ' is-warn' : ''}`}
      title={`验证码剩余 ${remaining} 秒`}
      style={inline ? undefined : { width: size, height: size }}
    >
      <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
        <circle className="cz-2fa-ring__track" cx="12" cy="12" r={RING_R} />
        <circle
          ref={circleRef}
          className="cz-2fa-ring__arc"
          cx="12"
          cy="12"
          r={RING_R}
          strokeDasharray={RING_C}
          strokeDashoffset={initialOffset}
        />
      </svg>
      <span className="cz-2fa-ring__num">{inline ? `${remaining}s` : remaining}</span>
    </span>
  );
}
