// 闲置预压缩看门狗（纯逻辑，不做 IO）：
// 主会话停下后，在提示缓存（1 小时 TTL）过期前 LEAD_MS 检查一次：上下文够大就请模型判断原任务是否还会继续，
// 会继续则由模型整理要点并调用 request_compaction。调度与校验在此，发消息 / 压缩流水线由 manager 接线。

import { IDLE_CHECK_PREFIX, type IdleCompactSettings } from '@cosyee/shared';
import { scheduler } from '../scheduler/index.js';

/** 缓存过期前的提前量 */
export const IDLE_LEAD_MS = 10 * 60 * 1000;
/** 只对 1 小时 TTL 的会话调度 */
export const IDLE_TTL_1H_MS = 60 * 60 * 1000;

/** 看门狗发给模型的消息（中文，不带品牌名；分钟数按常量计算） */
export function idleCheckText(ttlMs: number = IDLE_TTL_1H_MS, leadMs: number = IDLE_LEAD_MS): string {
  const idleMin = Math.round((ttlMs - leadMs) / 60000);
  const leadMin = Math.round(leadMs / 60000);
  return (
    `${IDLE_CHECK_PREFIX}会话已空闲约 ${idleMin} 分钟，提示缓存约 ${leadMin} 分钟后失效，之后续接要为整段上下文重新计费。请判断：最初的任务是否尚未完成、之后还会继续？\n` +
    `- 会继续：调用 request_compaction，不要继续推进任务本身。\n` +
    `- 已完成或不会继续：只回复「无需压缩」，不做其他操作。`
  );
}

export interface IdleAdvisorView {
  used: number;
  lastAssistantAt: number;
  ttlMs: number;
}

export interface IdleWatchDeps {
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (h: unknown) => void;
  settings: () => IdleCompactSettings;
  advisor: (id: string) => IdleAdvisorView | undefined;
  /** runner 存活且空闲、无压缩流水线 / 排空 / 暂存 / 待回应卡片 / 队列待发消息 */
  quiescent: (id: string) => boolean;
  /** 校验全部通过后发看门狗消息 */
  fire: (id: string) => void;
}

export class IdleCompactWatch {
  private readonly timers = new Map<string, unknown>();
  /** 本空闲期已检查过（直到有新消息才清除） */
  private readonly checked = new Set<string>();

  constructor(private readonly deps: IdleWatchDeps) {}

  /** 常规回合结束后（重新）安排；本空闲期已检查过则不再调度 */
  schedule(id: string): void {
    this.clearTimer(id);
    if (this.checked.has(id)) return;
    const a = this.deps.advisor(id);
    if (!a || a.lastAssistantAt <= 0 || a.ttlMs !== IDLE_TTL_1H_MS) return;
    if (!this.deps.settings().enabled) return;
    const delay = Math.max(0, a.lastAssistantAt + a.ttlMs - IDLE_LEAD_MS - this.deps.now());
    const h = this.deps.setTimer(() => {
      if (this.timers.get(id) !== h) return;
      this.timers.delete(id);
      scheduler.unobserve(`session.claude.idle-compact:${id}`);
      this.check(id);
    }, delay);
    (h as { unref?: () => void } | null)?.unref?.();
    this.timers.set(id, h);
    scheduler.observe({
      id: `session.claude.idle-compact:${id}`,
      owner: `session:${id}`,
      title: 'Claude 闲置预压缩看门狗',
      group: 'session',
      note: '由会话管理器的时钟与定时器驱动，在提示缓存失效前检查一次',
    });
  }

  /** 有新消息（看门狗自己发的除外）：取消定时器并清除「已检查」标记 */
  cancel(id: string): void {
    this.clearTimer(id);
    this.checked.delete(id);
  }

  /** 会话删除 / 关闭 */
  forget(id: string): void {
    this.cancel(id);
  }

  forgetAll(): void {
    for (const id of [...this.timers.keys()]) this.clearTimer(id);
    this.checked.clear();
  }

  has(id: string): boolean {
    return this.timers.has(id);
  }

  private clearTimer(id: string): void {
    const h = this.timers.get(id);
    if (h !== undefined) {
      this.deps.clearTimer(h);
      scheduler.unobserve(`session.claude.idle-compact:${id}`);
    }
    this.timers.delete(id);
  }

  private check(id: string): void {
    if (this.checked.has(id)) return;
    const s = this.deps.settings();
    const a = this.deps.advisor(id);
    if (!s.enabled || !a || a.ttlMs !== IDLE_TTL_1H_MS) return;
    const now = this.deps.now();
    if (a.used < s.minTokens) return;
    if (now - a.lastAssistantAt >= a.ttlMs) return;
    if (!this.deps.quiescent(id)) return;
    this.checked.add(id);
    this.deps.fire(id);
  }
}
