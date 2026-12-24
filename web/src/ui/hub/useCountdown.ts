// 倒计时：到点只触发一次；暂停时停在原处；rate 是倍速（0 = 停住）。返回剩余整秒。
import { useEffect, useRef, useState } from 'react';

export function useCountdown(seconds: number, { paused, rate = 1, onDone }: { paused: boolean; rate?: number; onDone: () => void }): number {
  const [left, setLeft] = useState(seconds * 1000);
  const remain = useRef(seconds * 1000);
  const fired = useRef(false);
  const done = useRef(onDone);
  useEffect(() => { done.current = onDone; });
  useEffect(() => {
    if (paused || rate <= 0 || fired.current) return;
    let last = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      remain.current = Math.max(0, remain.current - (now - last) * rate);
      last = now;
      setLeft(remain.current);
      if (remain.current > 0 || fired.current) return;
      fired.current = true;
      clearInterval(timer);
      done.current();
    }, 100);
    return () => clearInterval(timer);
  }, [paused, rate]);
  return Math.ceil(left / 1000);
}
