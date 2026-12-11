// 会话讨论定稿（record_decision 记的、纠正意图时自动记的、用户手动加的）的前端缓存。
// 右侧上下文面板「讨论定稿」与输入框上方的定稿横条共用这一份：按会话 LRU（最多 12 条），
// 内容不变时不换引用、不触发重渲染；写入来自 REST 拉取、WebSocket { t: 'decisions' } 快照与面板里的增删改。
import { useSyncExternalStore } from 'react';
import type { Decision } from '@cosyee/shared';
import { api } from './api';

export const DECISIONS_CACHE_MAX = 12;

interface CacheEntry {
  items: Decision[];
  key: string;
}

/** 按 sessionId 存的 LRU 缓存（Map 迭代顺序即访问顺序，末尾最新） */
const cache = new Map<string, CacheEntry>();
/** 当前选中会话 id：给 useDecisions() 无参调用方读取 */
let activeId: string | null = null;
const listeners = new Set<() => void>();

const emit = (): void => {
  for (const l of listeners) l();
};

/** 内容签名：编号、结论、理由、来源、取代关系与是否改过 */
function decisionsKey(items: readonly Decision[]): string {
  let out = '';
  for (const d of items) {
    out += `${d.n}\u0001${d.source}\u0001${d.decision}\u0001${d.reason}\u0001${d.replaces ?? ''}\u0001${d.edited ? 1 : 0}\u0001${d.at}\u0002`;
  }
  return out;
}

function touchEntry(id: string, entry: CacheEntry): void {
  cache.delete(id);
  cache.set(id, entry);
}

function evictOverflow(): void {
  while (cache.size > DECISIONS_CACHE_MAX) {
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

/** 写入一份完整列表；内容没变就不替换引用（先调用方用 prev === next 判断跳过重渲染） */
export function setDecisions(id: string, items: Decision[]): Decision[] {
  const prev = cache.get(id);
  if (prev && prev.key === decisionsKey(items)) {
    touchEntry(id, prev);
    return prev.items;
  }
  if (prev && prev.items === items) {
    touchEntry(id, prev);
    return items;
  }
  const entry: CacheEntry = { items, key: decisionsKey(items) };
  touchEntry(id, entry);
  evictOverflow();
  emit();
  return items;
}

/** 面板里增删改的返回结果写回缓存（服务端返回的就是整份快照） */
export function applyDecisionResult(id: string, items: Decision[]): Decision[] {
  return setDecisions(id, items);
}

/** 清掉某个会话的缓存（读取失败、会话被删） */
export function dropDecisions(id: string): void {
  if (cache.delete(id)) emit();
}

/** 切换当前活动会话指针，保留其他会话的缓存供切回时立即显示 */
export function setActiveDecisionSession(id: string | null): void {
  if (id) {
    const hit = cache.get(id);
    if (hit) touchEntry(id, hit);
  }
  if (activeId === id) return;
  activeId = id;
  emit();
}

/** 清空全部缓存与活动会话指针（测试 / 断线重连重读前） */
export function clearDecisions(): void {
  if (cache.size === 0 && activeId === null) return;
  cache.clear();
  activeId = null;
  emit();
}

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** 读指定会话的定稿；sessionId 为 undefined 时读当前活动会话。null = 还没读到 */
export function useDecisions(sessionId?: string | null): Decision[] | null {
  return useSyncExternalStore(subscribe, () => {
    if (sessionId === null) return null;
    const target = sessionId !== undefined ? sessionId : activeId;
    if (!target) return null;
    return cache.get(target)?.items ?? null;
  });
}

/** 当前缓存里的定稿（不订阅；给回调里用） */
export function peekDecisions(id: string): Decision[] | null {
  return cache.get(id)?.items ?? null;
}

/** 是否已缓存指定会话的定稿 */
export function hasDecisions(id: string): boolean {
  return cache.has(id);
}

/** 仍然有效的条目：没有被后来条目的 replaces 指到的编号 */
export function liveDecisions(items: readonly Decision[]): Decision[] {
  const replaced = new Set<number>();
  for (const d of items) if (typeof d.replaces === 'number') replaced.add(d.replaces);
  return items.filter((d) => !replaced.has(d.n));
}

/** 结论的第一行（横条胶囊上显示）：跳过代码围栏行，去掉行首 Markdown 标记（标题 / 引用 / 列表）与行内强调、代码、链接语法 */
export function decisionTitle(decision: string): string {
  const line = decision.split('\n').find((l) => l.trim() && !/^\s*(```|~~~)/.test(l));
  return (line ?? '')
    .trim()
    .replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)+/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|~~)(.+?)\1/g, '$2')
    .replace(/`([^`]+)`/g, '$1')
    .trim();
}

/** 正在拉的会话（避免面板与横条同时挂载时重复请求） */
const inflight = new Map<string, Promise<void>>();

/**
 * 确保某个会话的定稿已读入缓存：已有缓存直接返回；否则（并发时共用同一个请求）拉一次。
 * 拉取失败不清空已有缓存，只把错误抛给调用方决定要不要显示。
 */
export function ensureDecisions(id: string): Promise<void> {
  if (cache.has(id)) return Promise.resolve();
  const running = inflight.get(id);
  if (running) return running;
  const p = api.decisions(id)
    .then((r) => { setDecisions(id, r.items); })
    .finally(() => { inflight.delete(id); });
  inflight.set(id, p);
  return p;
}

/** 强制重读（断线重连、写操作后对账时用） */
export function refreshDecisions(id: string): Promise<void> {
  const running = inflight.get(id);
  if (running) return running;
  const p = api.decisions(id)
    .then((r) => { setDecisions(id, r.items); })
    .finally(() => { inflight.delete(id); });
  inflight.set(id, p);
  return p;
}
