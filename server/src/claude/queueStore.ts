// 主会话消息队列持久化：每会话一个文件 <state目录>/queues/<sessionId>.json。
// 使用 writeJsonAtomicSync 同步原子落盘，队列为空时删除文件，确保服务重启后未开始执行的消息不丢。
import fs from 'node:fs';
import path from 'node:path';
import type { CosyeeUserEvent, QueueItem, QueueMode } from '@cosyee/shared';
import { isSafeId } from '../engine/shared/pathIds.js';
import { writeJsonAtomicSync } from '../state.js';

export type QueuedMessageState = 'pending' | 'started' | 'held';
export type QueuedMessageHeldReason = 'compact' | 'restart';

export interface QueuedMessage {
  id: string;
  text: string;
  mode: QueueMode;
  createdAt: number;
  state: QueuedMessageState;
  heldReason?: QueuedMessageHeldReason;
  source?: CosyeeUserEvent['source'];
  /** 无人值守消息（定时任务）：计划模式会话只在这一轮用自动权限。旧版本忽略 */
  auto?: true;
}

const VALID_MODES: readonly QueueMode[] = ['next', 'later'];
const VALID_STATES: readonly QueuedMessageState[] = ['pending', 'started', 'held'];
const VALID_HELD_REASONS: readonly QueuedMessageHeldReason[] = ['compact', 'restart'];

function sanitizeEntry(raw: unknown): QueuedMessage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id) return null;
  if (typeof r.text !== 'string') return null;
  const mode: QueueMode = VALID_MODES.includes(r.mode as QueueMode) ? (r.mode as QueueMode) : 'next';
  const createdAt = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : 0;
  const state: QueuedMessageState = VALID_STATES.includes(r.state as QueuedMessageState)
    ? (r.state as QueuedMessageState)
    : 'pending';
  const heldReason =
    state === 'held' && VALID_HELD_REASONS.includes(r.heldReason as QueuedMessageHeldReason)
      ? (r.heldReason as QueuedMessageHeldReason)
      : undefined;
  const source: CosyeeUserEvent['source'] = r.source === 'system' || r.source === 'peer' ? r.source : undefined;
  return {
    id: r.id,
    text: r.text,
    mode,
    createdAt,
    state,
    ...(heldReason ? { heldReason } : {}),
    ...(source ? { source } : {}),
    ...(r.auto === true ? { auto: true as const } : {}),
  };
}

function sanitizeList(raw: unknown): QueuedMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: QueuedMessage[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const clean = sanitizeEntry(item);
    if (!clean || seen.has(clean.id)) continue;
    seen.add(clean.id);
    out.push(clean);
  }
  return out;
}

/** 将持久化队列条目转换为发往前端的 QueueItem[]（仅包含尚未开始执行的 pending / held） */
export function toQueueItems(items: readonly QueuedMessage[]): QueueItem[] {
  const out: QueueItem[] = [];
  for (const m of items) {
    if (m.state === 'started') continue;
    const item: QueueItem = {
      id: m.id,
      text: m.text,
      mode: m.mode,
      at: m.createdAt,
    };
    if (m.state === 'held' && m.heldReason) {
      item.held = m.heldReason;
    }
    out.push(item);
  }
  return out;
}

export class QueueStore {
  readonly dir: string;
  private tmpSeq = 0;

  constructor(stateDir: string) {
    this.dir = path.join(stateDir, 'queues');
  }

  /** 指定会话的队列文件绝对路径 */
  filePath(sessionId: string): string {
    if (!isSafeId(sessionId)) throw new Error(`非法的 sessionId: ${sessionId}`);
    return path.join(this.dir, `${sessionId}.json`);
  }

  /** 列出磁盘上存在队列文件的全部会话 id */
  listSessions(): string[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    const out: string[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (isSafeId(id)) out.push(id);
    }
    return out;
  }

  /** 读取会话的持久化队列（不存在或损坏返回空数组） */
  read(sessionId: string): QueuedMessage[] {
    if (!isSafeId(sessionId)) return [];
    const file = this.filePath(sessionId);
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      return sanitizeList(raw);
    } catch {
      return [];
    }
  }

  /** 整体同步原子落盘；列表为空时删除文件 */
  write(sessionId: string, items: readonly QueuedMessage[]): void {
    if (!isSafeId(sessionId)) return;
    const file = this.filePath(sessionId);
    const clean = sanitizeList(items);
    if (clean.length === 0) {
      this.removeFile(file);
      return;
    }
    try {
      writeJsonAtomicSync(file, clean, String(++this.tmpSeq));
    } catch (e) {
      console.warn(`[queueStore] 写入 ${path.basename(file)} 失败:`, e instanceof Error ? e.message : e);
    }
  }

  /** 按 id 去重写入或更新一条消息并同步落盘；已存在同 id 时原地更新 */
  upsert(sessionId: string, msg: QueuedMessage): QueuedMessage[] {
    if (!isSafeId(sessionId)) return [];
    const clean = sanitizeEntry(msg);
    if (!clean) return this.read(sessionId);
    const list = this.read(sessionId);
    const idx = list.findIndex((m) => m.id === clean.id);
    if (idx >= 0) {
      list[idx] = clean;
    } else {
      list.push(clean);
    }
    this.write(sessionId, list);
    return list;
  }

  /** 更新指定消息的状态（非 held 时自动清除 heldReason）；有变更才落盘 */
  updateState(
    sessionId: string,
    id: string,
    state: QueuedMessageState,
    heldReason?: QueuedMessageHeldReason,
  ): boolean {
    if (!isSafeId(sessionId) || !id) return false;
    const list = this.read(sessionId);
    const idx = list.findIndex((m) => m.id === id);
    if (idx < 0) return false;
    const cur = list[idx]!;
    const nextReason = state === 'held' ? heldReason : undefined;
    if (cur.state === state && cur.heldReason === nextReason) return false;
    list[idx] = {
      id: cur.id,
      text: cur.text,
      mode: cur.mode,
      createdAt: cur.createdAt,
      state,
      ...(nextReason ? { heldReason: nextReason } : {}),
      ...(cur.source ? { source: cur.source } : {}),
      ...(cur.auto ? { auto: true as const } : {}),
    };
    this.write(sessionId, list);
    return true;
  }

  /** 移除单条消息并同步落盘（为空时删文件）；返回被移除的条目或 null */
  remove(sessionId: string, id: string): QueuedMessage | null {
    if (!isSafeId(sessionId) || !id) return null;
    const list = this.read(sessionId);
    const idx = list.findIndex((m) => m.id === id);
    if (idx < 0) return null;
    const [removed] = list.splice(idx, 1);
    this.write(sessionId, list);
    return removed ?? null;
  }

  /** 批量移除指定 id 集合的消息并同步落盘（为空时删文件）；返回被移除的条目 */
  removeMany(sessionId: string, ids: ReadonlySet<string>): QueuedMessage[] {
    if (!isSafeId(sessionId) || ids.size === 0) return [];
    const list = this.read(sessionId);
    if (list.length === 0) return [];
    const kept: QueuedMessage[] = [];
    const removed: QueuedMessage[] = [];
    for (const m of list) {
      if (ids.has(m.id)) removed.push(m);
      else kept.push(m);
    }
    if (removed.length === 0) return [];
    this.write(sessionId, kept);
    return removed;
  }

  /** 按条件过滤删除消息并同步落盘（为空时删文件）；返回被移除的条目 */
  removeWhere(sessionId: string, predicate: (msg: QueuedMessage) => boolean): QueuedMessage[] {
    if (!isSafeId(sessionId)) return [];
    const list = this.read(sessionId);
    if (list.length === 0) return [];
    const kept: QueuedMessage[] = [];
    const removed: QueuedMessage[] = [];
    for (const m of list) {
      if (predicate(m)) removed.push(m);
      else kept.push(m);
    }
    if (removed.length === 0) return [];
    this.write(sessionId, kept);
    return removed;
  }

  /** 删除指定会话的队列文件 */
  delete(sessionId: string): void {
    if (!isSafeId(sessionId)) return;
    this.removeFile(this.filePath(sessionId));
  }

  private removeFile(file: string): void {
    try {
      fs.rmSync(file, { force: true });
    } catch { /* ignore */ }
  }
}
