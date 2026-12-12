import { useEffect, useReducer, useRef } from 'react';

/**
 * value 变成 null 后，在 ms 内继续返回上一份非 null 的值，超时才返回 null。
 * 用于「切换后数据要隔一两帧才到」的显示（例如新会话切换引擎时模型名、账号行），
 * 避免中间闪一下占位文字：旧值 → 新值 只换一次。在渲染期间同步判断，第一帧就不会闪。
 */
export function useHeldValue<T>(value: T | null, ms = 600): T | null {
  const last = useRef<{ v: T; since: number } | null>(null);
  const [, tick] = useReducer((n: number) => n + 1, 0);
  if (value !== null) last.current = { v: value, since: 0 };
  else if (last.current && last.current.since === 0) last.current.since = Date.now();
  const held = value === null && last.current && Date.now() - last.current.since < ms ? last.current.v : null;
  const holding = held !== null;
  useEffect(() => {
    if (!holding || !last.current) return;
    const t = window.setTimeout(tick, Math.max(0, ms - (Date.now() - last.current.since)) + 16);
    return () => window.clearTimeout(t);
  }, [holding, ms]);
  return value ?? held;
}
