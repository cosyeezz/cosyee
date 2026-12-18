// 会话纪要（record_decision 记的）的前端缓存。
// 供会话流末尾的纪要活动面板使用：按会话 LRU（最多 12 条），
// 内容不变时不换引用、不触发重渲染；写入来自 REST 拉取与 WebSocket { t: 'decisions' } 快照。
import { useSyncExternalStore } from 'react';
import type { Decision } from '@cosyee/shared';
import { api } from './api';

export const DECISIONS_CACHE_MAX = 12;
const TITLE_MAX_LEN = 40;

interface CacheEntry {
  items: Decision[];
  key: string;
  archived: number;
}

/** 按 sessionId 存的 LRU 缓存（Map 迭代顺序即访问顺序，末尾最新） */
const cache = new Map<string, CacheEntry>();
/** 纪要尚未加载时先记下的归档计数（不创建空缓存项，避免影响 hasDecisions） */
const pendingArchived = new Map<string, number>();
/** 当前选中会话 id：给 useDecisions() 无参调用方读取 */
let activeId: string | null = null;
const listeners = new Set<() => void>();

const emit = (): void => {
  for (const l of listeners) l();
};

/** 内容签名：文本与时间 */
function decisionsKey(items: readonly Decision[]): string {
  let out = '';
  for (const d of items) {
    out += `${d.text}\u0001${d.at}\u0002`;
  }
  return out;
}

function touchEntry(id: string, entry: CacheEntry): void {
  cache.delete(id);
  cache.set(id, entry);
}

function cleanArchived(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function archivedOf(id: string): number {
  return cache.get(id)?.archived ?? pendingArchived.get(id) ?? 0;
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

/** 写入一份完整列表；内容没变就不替换引用（先调用方用 prev === next 判断跳过重渲染）。archived 省略时保留旧计数 */
export function setDecisions(id: string, items: Decision[], archived?: number): Decision[] {
  const prev = cache.get(id);
  const nextArchived = archived !== undefined ? cleanArchived(archived) : prev?.archived ?? pendingArchived.get(id) ?? 0;
  if (archived !== undefined || pendingArchived.has(id)) pendingArchived.delete(id);
  const key = decisionsKey(items);
  if (prev && prev.key === key) {
    if (prev.archived === nextArchived) {
      touchEntry(id, prev);
      return prev.items;
    }
    touchEntry(id, { ...prev, archived: nextArchived });
    emit();
    return prev.items;
  }
  if (prev && prev.items === items) {
    const entry: CacheEntry = { items, key, archived: nextArchived };
    touchEntry(id, entry);
    if (prev.key !== key || prev.archived !== nextArchived) emit();
    return items;
  }
  const entry: CacheEntry = { items, key, archived: nextArchived };
  touchEntry(id, entry);
  evictOverflow();
  emit();
  return items;
}

/** 更新归档计数；纪要尚未缓存时先暂存，等 setDecisions 带上列表时一起生效 */
export function setDecisionArchived(id: string, archived: number): void {
  const count = cleanArchived(archived);
  const prev = cache.get(id);
  if (prev) {
    if (prev.archived === count) return;
    touchEntry(id, { ...prev, archived: count });
    emit();
    return;
  }
  const old = pendingArchived.get(id) ?? 0;
  if (old === count) return;
  if (count === 0) pendingArchived.delete(id);
  else pendingArchived.set(id, count);
  emit();
}

/** 清掉某个会话的缓存（读取失败、会话被删） */
export function dropDecisions(id: string): void {
  const removed = cache.delete(id);
  const removedPending = pendingArchived.delete(id);
  if (removed || removedPending) emit();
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
  if (cache.size === 0 && pendingArchived.size === 0 && activeId === null) return;
  cache.clear();
  pendingArchived.clear();
  activeId = null;
  emit();
}

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** 读指定会话的纪要；sessionId 为 undefined 时读当前活动会话。null = 还没读到 */
export function useDecisions(sessionId?: string | null): Decision[] | null {
  return useSyncExternalStore(subscribe, () => {
    if (sessionId === null) return null;
    const target = sessionId !== undefined ? sessionId : activeId;
    if (!target) return null;
    return cache.get(target)?.items ?? null;
  });
}

/** 当前缓存里的纪要（不订阅；给回调里用） */
export function peekDecisions(id: string): Decision[] | null {
  return cache.get(id)?.items ?? null;
}

/** 读指定会话的归档计数；sessionId 为 undefined 时读当前活动会话 */
export function useDecisionArchived(sessionId?: string | null): number {
  return useSyncExternalStore(subscribe, () => {
    if (sessionId === null) return 0;
    const target = sessionId !== undefined ? sessionId : activeId;
    if (!target) return 0;
    return archivedOf(target);
  });
}

/** 当前缓存里的归档计数（不订阅；给回调里用） */
export function peekDecisionArchived(id: string): number {
  return archivedOf(id);
}

/** 是否已缓存指定会话的纪要 */
export function hasDecisions(id: string): boolean {
  return cache.has(id);
}

/**
 * 列表行显示的第一句：跳过代码围栏行，去掉行首 Markdown 标记与行内语法，
 * 截到第一个 。！？. 或换行，默认最多 40 字。
 */
export function decisionTitle(text: string, maxLen = TITLE_MAX_LEN): string {
  const line = text.split('\n').find((l) => l.trim() && !/^\s*(```|~~~)/.test(l));
  const cleaned = (line ?? '')
    .trim()
    .replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)+/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|~~)(.+?)\1/g, '$2')
    .replace(/`([^`]+)`/g, '$1')
    .trim();
  if (!cleaned) return '';
  const m = /[。！？]|\.(?=\s|$)/.exec(cleaned);
  const first = m
    ? cleaned.slice(0, m.index + (m[0] === '！' || m[0] === '？' ? 1 : 0)).trim() || cleaned
    : cleaned;
  return first.length > maxLen ? `${first.slice(0, maxLen)}…` : first;
}

/** 正在拉的会话（避免并发重复请求） */
const inflight = new Map<string, Promise<void>>();

async function fetchDecisions(id: string): Promise<void> {
  const archivePromise = Promise.resolve()
    .then(() => api.decisionArchive(id))
    .then((r) => r, () => null);
  const r = await api.decisions(id);
  const archive = await archivePromise;
  setDecisions(id, r.items, archive ? archive.archivedCount : undefined);
}

/**
 * 确保某个会话的纪要已读入缓存：已有缓存直接返回；否则（并发时共用同一个请求）拉一次。
 * 拉取失败不清空已有缓存，只把错误抛给调用方决定要不要显示。
 */
export function ensureDecisions(id: string): Promise<void> {
  if (cache.has(id)) return Promise.resolve();
  const running = inflight.get(id);
  if (running) return running;
  const p = fetchDecisions(id).finally(() => { inflight.delete(id); });
  inflight.set(id, p);
  return p;
}

/** 强制重读（断线重连、轮结束后对账时用） */
export function refreshDecisions(id: string): Promise<void> {
  const running = inflight.get(id);
  if (running) return running;
  const p = fetchDecisions(id).finally(() => { inflight.delete(id); });
  inflight.set(id, p);
  return p;
}
