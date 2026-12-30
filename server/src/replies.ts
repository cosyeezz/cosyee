// 按会话持久化回复关系（replyTo）：记录在 ~/.cosyee/state.json 的 replies 字段里。
import type { ReplyMap, ReplySource } from '@cosyee/shared';
import { isSafeId, sessionEntry, setSessionEntry } from './engine/shared/pathIds.js';
import type { StateStore } from './workspaces.js';

export const REPLY_EXACT_MAX = 2000;
export const REPLY_CONTEXT_MAX = 64;
export const REPLY_MAX_PER_SESSION = 500;
export const REPLY_MAX_SOURCES = 20;

/** 校验并清洗一组回复原文段：只保留 msgId / exact 为非空字符串的项，截断超长文本，最多保留 20 段。 */
export function sanitizeReplySources(raw: unknown): ReplySource[] {
  if (!Array.isArray(raw)) return [];
  const out: ReplySource[] = [];
  for (const item of raw) {
    if (out.length >= REPLY_MAX_SOURCES) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    if (typeof o.msgId !== 'string' || !o.msgId.trim()) continue;
    if (typeof o.exact !== 'string' || !o.exact) continue;
    const src: ReplySource = {
      msgId: o.msgId,
      exact: o.exact.slice(0, REPLY_EXACT_MAX),
    };
    if (typeof o.toolUseId === 'string' && o.toolUseId && o.toolUseId.length <= 200) src.toolUseId = o.toolUseId;
    if (typeof o.prefix === 'string' && o.prefix) src.prefix = o.prefix.slice(0, REPLY_CONTEXT_MAX);
    if (typeof o.suffix === 'string' && o.suffix) src.suffix = o.suffix.slice(0, REPLY_CONTEXT_MAX);
    out.push(src);
  }
  return out;
}

/** 校验并清洗单个会话的 ReplyMap：最多保留 500 条（超限时保留较新的条目），空列表条目丢弃。 */
export function sanitizeReplyMap(raw: unknown): ReplyMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return Object.create(null);
  const entries: [string, ReplySource[]][] = [];
  for (const [msgId, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!msgId) continue;
    const list = sanitizeReplySources(v);
    if (!list.length) continue;
    entries.push([msgId, list]);
  }
  const sliced = entries.length > REPLY_MAX_PER_SESSION ? entries.slice(entries.length - REPLY_MAX_PER_SESSION) : entries;
  const out: ReplyMap = Object.create(null);
  for (const [k, v] of sliced) out[k] = v;
  return out;
}

/** 校验并清洗持久化状态里的 replies（按 sessionId 索引）。 */
export function sanitizeReplies(raw: unknown): Record<string, ReplyMap> {
  const out: Record<string, ReplyMap> = Object.create(null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [sid, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!isSafeId(sid)) continue;
    const map = sanitizeReplyMap(v);
    if (Object.keys(map).length > 0) out[sid] = map;
  }
  return out;
}

export class Replies {
  constructor(private readonly store: StateStore) {}

  /** 记录某条用户消息回复了哪些原文；清洗后为空或 id 不合法时忽略。 */
  record(sessionId: string, msgId: string, sources: unknown): void {
    if (!isSafeId(sessionId) || !msgId) return;
    const clean = sanitizeReplySources(sources);
    if (!clean.length) return;
    const all = (this.store.state.replies ??= Object.create(null));
    const map = sessionEntry<ReplyMap>(all, sessionId) ?? Object.create(null) as ReplyMap;
    setSessionEntry(all, sessionId, map);
    // 重新插入以维持插入顺序（最近记录在末尾），超过上限时淘汰最早的条目
    delete map[msgId];
    setSessionEntry(map, msgId, clean);
    const keys = Object.keys(map);
    if (keys.length > REPLY_MAX_PER_SESSION) {
      for (const k of keys.slice(0, keys.length - REPLY_MAX_PER_SESSION)) delete map[k];
    }
    this.store.save();
  }

  /** 读取某个会话的回复关系（副本）；没有则返回 {}。 */
  get(sessionId: string): ReplyMap {
    const map = sessionEntry(this.store.state.replies, sessionId);
    const out: ReplyMap = Object.create(null);
    if (!map) return out;
    for (const [k, list] of Object.entries(map)) {
      out[k] = list.map((s) => ({ ...s }));
    }
    return out;
  }

  /** 清除某个会话的回复关系（永久删除时调用）。 */
  clear(sessionId: string): void {
    const all = this.store.state.replies;
    if (!all || !Object.hasOwn(all, sessionId)) return;
    delete all[sessionId];
    this.store.save();
  }
}
