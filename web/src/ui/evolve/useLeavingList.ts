// 列表增删的过渡：新出现的项标 fresh（淡入上移），消失的项留着标 leaving（收起淡出）播完再真正移除。
// scope 变了（切换页签）视为换了一份列表：直接替换，不播任何增删动画；第一次载入也不播。
import { useEffect, useRef, useState } from 'react';

export interface Shown<T> {
  item: T;
  leaving: boolean;
  fresh: boolean;
}

interface State<T> {
  scope: string;
  list: Shown<T>[];
  /** 这个 scope 下已经载入过一次（第一次载入不播新增动画） */
  loaded: boolean;
}

export function useLeavingList<T>(items: T[] | null, idOf: (t: T) => string, scope: string, leaveMs = 260, freshMs = 600): Shown<T>[] {
  const [state, setState] = useState<State<T>>({ scope, list: [], loaded: false });
  const idRef = useRef(idOf);
  idRef.current = idOf;
  const timers = useRef(new Set<number>());
  useEffect(() => () => { for (const t of timers.current) window.clearTimeout(t); }, []);

  useEffect(() => {
    if (!items) return;
    const id = idRef.current;
    setState((prev) => {
      if (prev.scope !== scope) return { scope, loaded: true, list: items.map((item) => ({ item, leaving: false, fresh: false })) };
      const prevIds = new Set(prev.list.filter((s) => !s.leaving).map((s) => id(s.item)));
      const nowIds = new Set(items.map(id));
      const next: Shown<T>[] = items.map((item) => ({ item, leaving: false, fresh: prev.loaded && !prevIds.has(id(item)) }));
      // 之前就在的保持原样，已经在淡出的没有回来就继续留着
      prev.list.forEach((s, idx) => {
        if (nowIds.has(id(s.item))) return;
        next.splice(Math.min(idx, next.length), 0, { item: s.item, leaving: true, fresh: false });
      });
      return { scope, loaded: true, list: next };
    });
  }, [items, scope]);

  const hasLeaving = state.list.some((s) => s.leaving);
  const hasFresh = state.list.some((s) => s.fresh);
  useEffect(() => {
    if (!hasLeaving) return;
    const t = window.setTimeout(() => {
      timers.current.delete(t);
      setState((p) => ({ ...p, list: p.list.filter((s) => !s.leaving) }));
    }, leaveMs);
    timers.current.add(t);
  }, [hasLeaving, leaveMs, state.list]);
  useEffect(() => {
    if (!hasFresh) return;
    const t = window.setTimeout(() => {
      timers.current.delete(t);
      setState((p) => ({ ...p, list: p.list.map((s) => (s.fresh ? { ...s, fresh: false } : s)) }));
    }, freshMs);
    timers.current.add(t);
  }, [hasFresh, freshMs, state.list]);

  // scope 刚变、状态还没跟上的那一帧：直接按新列表显示，避免闪一下旧页签的内容
  if (state.scope !== scope) return (items ?? []).map((item) => ({ item, leaving: false, fresh: false }));
  return state.list;
}
