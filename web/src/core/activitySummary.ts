// 会话活动汇总（服务端 /api/sessions/:id/activity 按全量活跃分支算好的子代理、技能、MCP 与调用次数）。
// 历史按轮懒加载后，前端已加载的轮次不全，会话级统计以它为准；当前选中会话的汇总放在这个小 store 里，
// 会话流的 SessionDock、上下文面板与工具 / 技能预览卡都从这里读，不用层层传 props。
import { useSyncExternalStore } from 'react';
import type { SessionActivity as ActivitySummary } from '@cosyee/shared';

export type { ActivitySummary };

let current: { id: string; data: ActivitySummary } | null = null;
const listeners = new Set<() => void>();

const emit = (): void => {
  for (const l of listeners) l();
};

/** 内容没变（含叠加的实时委派状态）就不替换引用，避免无谓重渲染；version 不覆盖实时委派状态，所以整体比较 */
export function setActivitySummary(id: string, data: ActivitySummary | null): void {
  if (!data) {
    if (current?.id === id) {
      current = null;
      emit();
    }
    return;
  }
  if (current && current.id === id && JSON.stringify(current.data) === JSON.stringify(data)) return;
  current = { id, data };
  emit();
}

export function clearActivitySummary(): void {
  if (!current) return;
  current = null;
  emit();
}

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** 读指定会话的汇总；sessionId 为空时读当前存着的那份（预览卡等拿不到会话 id 的地方用） */
export function useActivitySummary(sessionId?: string | null): ActivitySummary | null {
  const snap = useSyncExternalStore(subscribe, () => current);
  if (!snap) return null;
  if (sessionId !== undefined && sessionId !== null && snap.id !== sessionId) return null;
  if (sessionId === null) return null;
  return snap.data;
}

/** 换会话时丢掉别的会话的汇总，免得预览卡、上下文面板串到上一个会话的次数 */
export function keepActivitySummaryFor(id: string): void {
  if (current && current.id !== id) clearActivitySummary();
}

/** 当前存着的汇总（不订阅；给回调里用） */
export function peekActivitySummary(id: string): ActivitySummary | null {
  return current && current.id === id ? current.data : null;
}
