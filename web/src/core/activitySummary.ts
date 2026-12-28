// 会话活动汇总（服务端 /api/sessions/:id/activity 按全量活跃分支算好的子代理、技能、MCP 与调用次数）。
// 历史按轮懒加载后，前端已加载的轮次不全，会话级统计以它为准；按会话 LRU 缓存（最多 12 条），
// 切换回已缓存的会话时立即可读，后台刷新内容不变时不替换引用、不触发重渲染。
import { useSyncExternalStore } from 'react';
import type { SessionActivity as ActivitySummary } from '@cosyee/shared';

export type { ActivitySummary };

export const ACTIVITY_CACHE_MAX = 12;

interface CacheEntry {
  data: ActivitySummary;
  key: string;
}

/** 按 sessionId 存的 LRU 缓存（Map 迭代顺序即访问顺序，末尾最新） */
const cache = new Map<string, CacheEntry>();
/** 当前选中会话 id：给 useActivitySummary() 无参调用方（如 CallsCard）读取 */
let activeId: string | null = null;
const listeners = new Set<() => void>();

const emit = (): void => {
  for (const l of listeners) l();
};

/** 叠加在 version 之上的实时委派状态键（version 覆盖落盘记录，不覆盖内存委派状态） */
function delegateOverlayKey(subagents: ActivitySummary['subagents']): string {
  if (subagents.length === 0) return '';
  let out = '';
  for (let i = 0; i < subagents.length; i++) {
    const s = subagents[i]!;
    out += `${s.toolUseId}:${s.owned ?? ''}:${s.status}:${s.delegateState ?? ''}:${s.endedAt ?? ''}:${s.startedAt ?? ''}:${s.route?.backend ?? ''}:${s.route?.accountId ?? ''}:${s.route?.model ?? ''}:${s.route?.effort ?? ''}:${s.model ?? ''}:${s.effort ?? ''};`;
  }
  return out;
}

function activityKey(data: ActivitySummary): string {
  if (!data.version) return JSON.stringify(data);
  return `${data.version}\n${delegateOverlayKey(data.subagents)}`;
}

function touchEntry(id: string, entry: CacheEntry): void {
  cache.delete(id);
  cache.set(id, entry);
}

function evictOverflow(): void {
  while (cache.size > ACTIVITY_CACHE_MAX) {
    let victim: string | undefined;
    for (const k of cache.keys()) {
      if (k !== activeId) {
        victim = k;
        break;
      }
    }
    if (victim === undefined) victim = cache.keys().next().value;
    if (victim === undefined) break;
    cache.delete(victim);
  }
}

/** 内容没变（version + 叠加的实时委派状态）就不替换引用，避免无谓重渲染 */
export function setActivitySummary(id: string, data: ActivitySummary | null): void {
  if (!data) {
    if (cache.delete(id)) emit();
    return;
  }
  const prev = cache.get(id);
  if (prev && prev.data === data) {
    touchEntry(id, prev);
    return;
  }
  const key = activityKey(data);
  if (prev && prev.key === key) {
    touchEntry(id, prev);
    return;
  }
  touchEntry(id, { data, key });
  evictOverflow();
  emit();
}

/** 切换当前活动会话指针，保留其他会话的缓存供切回时立即显示 */
export function setActiveActivitySession(id: string | null): void {
  if (id) {
    const hit = cache.get(id);
    if (hit) touchEntry(id, hit);
  }
  if (activeId === id) return;
  activeId = id;
  emit();
}

/** 清空全部缓存与活动会话指针 */
export function clearActivitySummary(): void {
  if (cache.size === 0 && activeId === null) return;
  cache.clear();
  activeId = null;
  emit();
}

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** 读指定会话的汇总；sessionId 为 undefined 时读当前活动会话（预览卡等拿不到会话 id 的地方用） */
export function useActivitySummary(sessionId?: string | null): ActivitySummary | null {
  return useSyncExternalStore(subscribe, () => {
    if (sessionId === null) return null;
    const target = sessionId !== undefined ? sessionId : activeId;
    if (!target) return null;
    return cache.get(target)?.data ?? null;
  });
}

/** 换会话时切换活动指针，不再清掉其他会话的缓存 */
export function keepActivitySummaryFor(id: string): void {
  setActiveActivitySession(id);
}

/** 当前缓存里的汇总（不订阅；给回调里用） */
export function peekActivitySummary(id: string): ActivitySummary | null {
  return cache.get(id)?.data ?? null;
}

/** 是否已缓存指定会话的汇总 */
export function hasActivitySummary(id: string): boolean {
  return cache.has(id);
}
