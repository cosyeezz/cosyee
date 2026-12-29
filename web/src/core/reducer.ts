// 会话流视图模型 reducer：CLI 事件（实时）/ jsonl 条目（历史）→ Turn[]。
// 纯函数、不可变更新、无 React/DOM 依赖；不认识的事件一律忽略，不抛错。规则见 SPEC.md §4。
// 实现拆在 reducer/ 下：core（草稿与簿记）、live（实时事件）、history（历史条目）、util（摘要等小工具）。

import { delegateRouteOf, type DelegateRunRoute, type RunStatus, type SessionMeta, type Turn } from '@cosyee/shared';
import { batch, cloneTurn, commit, finishTurn, isActive, openDraft, touch, type ConvState } from './reducer/core';
import { buildFromHistory, buildSubagentHistory, buildSubagentTurn, prependFromHistory, type DelegateNoteAt, type SubagentHistory } from './reducer/history';
import { applyLive } from './reducer/live';
import { trimCache } from './reducer/cacheHit';
import { isObj, str, toolSummary } from './reducer/util';
import { parseUserText } from './composer';

export type { ConvState } from './reducer/core';
export { applyDelegates, applyDelegateNotification } from './reducer/delegate';
export { toolSummary };

export function initState(): ConvState {
  return { turns: [], meta: {}, book: null };
}

/**
 * 应用一个实时事件（CLI stdout 的一行 JSON，或后端合成的 cosyee_user）。
 * now 用作没有时间戳的事件的结束时间，默认 Date.now()。
 */
export function applyEvent(s: ConvState, e: unknown, now: number = Date.now()): ConvState {
  return applyLive(s, e, now);
}

/**
 * 进程状态变化兜底：
 * - exited：当前轮未结束 → error，reason 取 error 文案（已收到成功 result、只在等后台时按 done）；
 * - idle：当前轮未结束 → done（result 之后还在等后台子代理但进程已空闲时也在此收尾）。
 */
export function applyStatus(s: ConvState, status: RunStatus, error?: string, now: number = Date.now()): ConvState {
  const last = s.turns[s.turns.length - 1];
  if (!last || (status !== 'exited' && status !== 'idle')) return s;
  const clearPersistent = status === 'exited' && !!last.persistentTasks?.length;
  if (!isActive(last) && !clearPersistent) return s;
  const t = cloneTurn(last);
  if (isActive(t)) {
    // 已收到成功 result、只在等后台时进程退出：这一轮本身已成功，按 done 收尾（与服务端不重试一致）
    if (status === 'exited' && !(s.book?.pending && !s.book.inRound)) finishTurn(t, 'error', now, error || '会话进程已退出');
    else finishTurn(t, 'done', now);
  }
  if (status === 'exited') delete t.persistentTasks;
  const book = status === 'exited' && s.book ? { ...s.book, bgTasks: {} } : s.book;
  return { ...s, turns: [...s.turns.slice(0, -1), t], book };
}

/** 主会话 jsonl 条目 → 状态。opts.running：进程仍在跑，最后一轮保持未结束 */
export function fromHistory(
  entries: unknown[],
  opts?: { running?: boolean; turnOffset?: number; crossSegment?: boolean; meta?: Pick<SessionMeta, 'cache' | 'compactions'>; notesOut?: DelegateNoteAt[]; peerMsgIds?: readonly string[] },
): ConvState {
  return buildFromHistory(entries, opts);
}

export type { DelegateNoteAt };

/**
 * 分页向上翻页时把更早的条目拼到当前会话状态前面。
 * newerNotes：已加载页里的委派通知，用来落定更早一页里调用、后来才完成的委派；notesOut 收集更早这页自己的通知
 */
export function prependHistory(
  conv: ConvState,
  olderEntries: unknown[],
  startTurn: number,
  newerNotes?: readonly DelegateNoteAt[],
  notesOut?: DelegateNoteAt[],
  peerMsgIds?: readonly string[],
  crossSegment = false,
): ConvState {
  return prependFromHistory(conv, olderEntries, startTurn, newerNotes, notesOut, peerMsgIds, crossSegment);
}

/**
 * 订阅时的 replay：丢掉历史里最后一条真实用户消息开始的那一轮（及之后），再依次应用 replay 事件。
 * replay 里含 cosyee_user 时：
 * - 带 id：历史里有 userId 相同的轮就从那一轮起丢掉（含其后的 steering 轮），没有就不丢（历史还没落盘）；
 * - 不带 id（旧数据）：只有历史最后一轮的用户消息与之相同才丢（历史还没落盘时不会误删上一轮）。
 * 不含 cosyee_user 但有开轮事件时（后台子代理 / 委派完成后 CLI 自动续轮）：续轮在实时里不开新轮、在历史里也并在
 * 最后一轮，且已落盘的部分历史里都有——既不能丢最后一轮（只有一轮的会话会整个变空、每重连一次少一轮），也不能再重放
 * （内容重复）：只把最后一轮重新打开为进行中，之后的实时事件接着往上加。调用方负责在拉历史之后再应用 replay。
 * 只有空闲时的零散事件（切权限模式带来的 system/status 等）照常应用到最后一轮。
 * 对同一份 replay 重复调用结果相同（断线重连安全）。
 */
export function applyReplay(s: ConvState, events: unknown[], now: number = Date.now()): ConvState {
  if (events.length === 0) return s;
  let base = s;
  const last = s.turns[s.turns.length - 1];
  if (last) {
    const offset = s.turnOffset ?? 0;
    const first = events.find((e) => isObj(e) && e.type === 'cosyee_user');
    const id = isObj(first) ? str(first.id) : '';
    if (id) {
      const at = s.turns.findIndex((t) => t.userId === id);
      if (at >= 0) base = { ...s, turns: s.turns.slice(0, at), meta: trimCache(s.meta, offset + at), book: null };
    } else if (isObj(first)) {
      if (parseUserText(str(first.text)).userText === last.userText) {
        base = { ...s, turns: s.turns.slice(0, -1), meta: trimCache(s.meta, offset + s.turns.length - 1), book: null };
      }
    } else if (events.some(isTurnStart)) {
      return resumeLast(s, now);
    }
  }
  return applyEvents(base, events);
}

/** 自动续轮的 replay：最后一轮重新打开为进行中（已在进行中则内容不变） */
function resumeLast(s: ConvState, now: number): ConvState {
  const d = openDraft(s, now);
  if (!d) return s;
  touch(d, '');
  return commit(s, d);
}

/** 能开出一轮的 CLI 事件（与后端 runner 的判定一致）；只有 system/status 之类时不算 replay 了一轮 */
function isTurnStart(e: unknown): boolean {
  return isObj(e) && ((e.type === 'system' && e.subtype === 'init') || e.type === 'stream_event' || e.type === 'assistant');
}

/** 依次应用一批实时事件（共享草稿，只在开头克隆一次；结果与逐个 applyEvent 相同） */
export function applyEvents(s: ConvState, events: unknown[], now?: number): ConvState {
  return batch(() => {
    let cur = s;
    for (const e of events) cur = applyLive(cur, e, now ?? Date.now());
    return cur;
  });
}

export { batch };

/**
 * rewind 成功后的本地回退：删掉 userId 相同的那一轮及其后所有轮（含 steering 轮）。找不到目标则原样返回。
 */
export function rewindTo(s: ConvState, userId: string): ConvState {
  const at = s.turns.findIndex((t) => t.userId === userId);
  if (at < 0) return s;
  return { ...s, turns: s.turns.slice(0, at), meta: trimCache(s.meta, (s.turnOffset ?? 0) + at), book: null };
}

/** 子代理 jsonl 条目 → 它自己的一轮（浮层打开历史会话里的子代理时用；实时子代理直接取 turn.subagents[i].turn） */
export function subagentTurnFromHistory(entries: unknown[], opts: { title: string; toolUseId: string }): Turn {
  return buildSubagentTurn(entries, opts);
}

/** 子代理 jsonl 条目 → 轮次 + 用量（cache / contextWindow） */
export function subagentHistoryFromHistory(entries: unknown[], opts: { title: string; toolUseId: string; running?: boolean }): SubagentHistory {
  return buildSubagentHistory(entries, opts);
}

export type { SubagentHistory };

export { recordFuller, withRecord } from './reducer/delegate';

/** 子代理 jsonl 里实际使用的思考强度（第一条带 effort 的 assistant 消息）；没有返回 undefined */
export function subagentEffortFromHistory(entries: unknown[]): string | undefined {
  for (const e of entries) {
    if (isObj(e) && e.type === 'assistant' && str(e.effort)) return str(e.effort);
  }
  return undefined;
}

/** 委派过程记录里实际用的后端 / 账号 / 模型（最后一条路线条目）；旧记录没有返回 undefined */
export function delegateRouteFromHistory(entries: unknown[]): DelegateRunRoute | undefined {
  let out: DelegateRunRoute | undefined;
  for (const e of entries) out = delegateRouteOf(e) ?? out;
  return out;
}

/** 子代理 jsonl 里实际使用的模型（第一条带 model 的 assistant 消息）；没有返回 undefined */
export function subagentModelFromHistory(entries: unknown[]): string | undefined {
  for (const e of entries) {
    if (isObj(e) && e.type === 'assistant' && isObj(e.message) && str(e.message.model)) return str(e.message.model);
  }
  return undefined;
}
