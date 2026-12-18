import { randomUUID } from 'node:crypto';
import {
  IDLE_CHECK_PREFIX, sanitizeIdleCompact, sanitizeIdleCompactTokens,
  type EngineEvent, type EngineMessage, type IdleCompactSettings, type SendResult,
} from '@cosyee/shared';
import type { Scheduler } from '../../scheduler/index.js';
import { fault } from '../contract.js';

export const IDLE_LEAD_MS = 10 * 60_000;
export const IDLE_TTL_1H_MS = 60 * 60_000;

export function idleCheckText(ttlMs = IDLE_TTL_1H_MS, leadMs = IDLE_LEAD_MS): string {
  const idleMin = Math.round((ttlMs - leadMs) / 60_000);
  const leadMin = Math.round(leadMs / 60_000);
  return (
    `${IDLE_CHECK_PREFIX}会话已空闲约 ${idleMin} 分钟，提示缓存约 ${leadMin} 分钟后失效，之后续接要为整段上下文重新计费。请判断：最初的任务是否尚未完成、之后还会继续？\n` +
    `- 会继续：调用 request_compaction，不要继续推进任务本身。\n` +
    `- 已完成或不会继续：只回复「无需压缩」，不做其他操作。`
  );
}

export interface IdleAdvisorView {
  used: number;
  lastAssistantAt: number;
  /** 仅由主会话的明确缓存证据提供。 */
  ttlMs?: number | null;
}

export interface IdleCompactOptions {
  now(): number;
  /** 与 setTimeout 一致，用第三个参数传递本次登记，所有会话复用同一回调。 */
  setTimer<T>(fn: (value: T) => void, ms: number, value: T): unknown;
  clearTimer(handle: unknown): void;
  scheduler: Pick<Scheduler, 'observe' | 'unobserve'>;
  store: { get(): unknown; set(value: IdleCompactSettings): void };
  broadcast(settings: IdleCompactSettings): void;
  /** 设置更新时枚举当前运行会话，不保留冷会话列表。 */
  sessions(): Iterable<string>;
  /** 返回实际存活的驱动实例。MainSession 在驱动退出后仍可存在。 */
  live(id: string): object | undefined;
  advisor(id: string): IdleAdvisorView | undefined;
  /** 覆盖关停、排空、暂存、队列（含 held）、卡片、后台任务和压缩等。 */
  quiescent(id: string): boolean;
  send(id: string, message: EngineMessage, live: object): Promise<SendResult>;
  onError(id: string, error: unknown): void | Promise<void>;
}

export interface IdleCompactRequest {
  readonly sessionId: string;
  readonly origin: 'idle';
  readonly focus: string;
}

export interface IdleTurnEnd {
  quiet: boolean;
  resume: false;
  compact?: IdleCompactRequest;
}

/** 普通与静默收尾都要更新会话列表和占用。是否需要重建进程由宿主处理。 */
export function publishTurnEnd(end: IdleTurnEnd | undefined, effects: {
  turnFinished(): void;
  touch(): void;
  changed(): void;
  notifyPeerTurnEnd(): void;
  notifyTurnEnd(): void;
  refreshContext(): void;
}) {
  if (!end?.quiet) {
    effects.turnFinished();
    effects.touch();
  }
  effects.changed();
  if (!end?.quiet) {
    effects.notifyPeerTurnEnd();
    effects.notifyTurnEnd();
  }
  effects.refreshContext();
}

interface Alarm {
  id: string;
  live: object;
  job: string;
  handle: unknown;
}

interface Checked {
  live: object;
  /** 投递前登记，允许 turn.start 先于 send 返回。收尾后只留本空闲期已检查的标记。 */
  active?: {
    messageId: string;
    quiet: boolean;
    epoch?: string;
    turnId?: string;
    compacted?: boolean;
    compact?: IdleCompactRequest;
  };
}

/** 有效窗口为 [最后回复 + 50 分钟, 最后回复 + 60 分钟)。 */
function delay(view: IdleAdvisorView | undefined, now: number) {
  if (view?.ttlMs !== IDLE_TTL_1H_MS || !Number.isFinite(view.lastAssistantAt)
    || view.lastAssistantAt <= 0 || !Number.isFinite(now) || view.lastAssistantAt > now) return;
  const left = view.lastAssistantAt + view.ttlMs - now;
  if (left > 0) return Math.max(0, left - IDLE_LEAD_MS);
}

export class IdleCompact {
  private readonly entries = new Map<string, Alarm | Checked>();
  // 时间只排除更早的回复。同毫秒的新旧用量由宿主按消息和回合过滤后再交给 advisor。
  private lastMessageAt = new WeakMap<object, number>();
  private settings: IdleCompactSettings;
  private disposed = false;

  constructor(private readonly options: IdleCompactOptions) {
    this.settings = sanitizeIdleCompact(options.store.get());
  }

  get size() { return this.entries.size; }
  idleCompactSettings() { return { ...this.settings }; }

  setIdleCompact(patch: unknown): IdleCompactSettings {
    if (this.disposed) throw fault('SESSION_CLOSED', '闲置预压缩已关闭');
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)
      || !('enabled' in patch || 'minTokens' in patch)) {
      throw fault('INVALID_ARGUMENT', '闲置预压缩设置无效');
    }
    const enabled = 'enabled' in patch ? patch.enabled : this.settings.enabled;
    const minTokens = 'minTokens' in patch ? sanitizeIdleCompactTokens(patch.minTokens) : this.settings.minTokens;
    if (typeof enabled !== 'boolean' || minTokens === null) {
      throw fault('INVALID_ARGUMENT', '闲置预压缩设置无效');
    }
    const next = { enabled, minTokens };
    this.options.store.set({ ...next });
    this.settings = next;
    // 关闭只撤未触发的计时，不能让正在收尾的静默轮变为普通轮，或重开后重复检查。
    for (const [id, entry] of this.entries) {
      if ('job' in entry || this.options.live(id) !== entry.live) this.forget(id);
    }
    if (enabled) {
      for (const id of this.options.sessions()) {
        if (this.entries.has(id)) continue;
        try {
          if (this.options.quiescent(id)) this.schedule(id);
        } catch (error) {
          void this.report(id, error);
        }
      }
    }
    this.options.broadcast({ ...next });
    return { ...next };
  }

  /** 常规回合结束后调用。过了检查点但尚未过期时，异步安排立即复核。 */
  schedule(id: string) {
    if (this.disposed || !this.settings.enabled) return;
    const o = this.options;
    const previous = this.entries.get(id);
    if (previous) {
      if (!('job' in previous) && previous.live === o.live(id)) return;
      this.forget(id);
      if (!this.canArm(id)) return;
    }
    const view = o.advisor(id);
    const ms = delay(view, o.now());
    if (!view || ms === undefined) return;
    const live = o.live(id);
    if (!live || view.lastAssistantAt < (this.lastMessageAt.get(live) ?? 0) || !this.canArm(id)) return;
    const job = `session.engine.idle-compact:${id}`;
    const alarm: Alarm = { id, live, job, handle: undefined };
    alarm.handle = o.setTimer(this.check, ms, alarm);
    (alarm.handle as { unref?(): void } | null)?.unref?.();
    this.entries.set(id, alarm);
    o.scheduler.observe({
      id: job, owner: `session:${id}`, title: '闲置预压缩看门狗', group: 'session',
      note: '在提示缓存失效前检查一次',
    });
  }

  // 撤观测和读取宿主状态都可能同步重入，不能覆盖新登记或在关闭后重新挂计时。
  private canArm(id: string) {
    return !this.disposed && this.settings.enabled && !this.entries.has(id);
  }

  /** 所有新消息都结束上一空闲期，仅豁免本实例生成的检查消息。 */
  onMessage(id: string, messageId: string) {
    if (this.disposed) return;
    const entry = this.entries.get(id);
    const active = entry && !('job' in entry) ? entry.active : undefined;
    if (active?.messageId === messageId) return;
    const live = this.options.live(id);
    if (live) this.lastMessageAt.set(live, this.options.now());
    if (active?.turnId && entry?.live === live) {
      active.quiet = false;
      return;
    }
    this.forget(id);
  }

  /** 驱动退出时传原实例，避免旧进程的迟到退出撤销同 ID 的新排期。 */
  forget(id: string, live?: object) {
    const entry = this.entries.get(id);
    if (!entry || (live && entry.live !== live)) return;
    this.entries.delete(id);
    if ('job' in entry) {
      this.options.clearTimer(entry.handle);
      this.options.scheduler.unobserve(entry.job);
    }
  }

  dispose() {
    this.disposed = true;
    for (const id of this.entries.keys()) this.forget(id);
    this.lastMessageAt = new WeakMap();
  }

  private meetsThreshold(view: IdleAdvisorView) {
    return Number.isFinite(view.used) && view.used >= this.settings.minTokens;
  }

  private readonly check = (alarm: Alarm) => {
    const { id } = alarm;
    // 定时器句柄可能复用，按登记对象比较。先撤观测，再复核最新状态。
    if (this.entries.get(id) !== alarm) return;
    const o = this.options;
    try {
      o.scheduler.unobserve(alarm.job);
      if (this.entries.get(id) !== alarm || !this.settings.enabled || o.live(id) !== alarm.live) return;
      const view = o.advisor(id);
      const ms = delay(view, o.now());
      if (this.entries.get(id) !== alarm || !view || ms === undefined
        || view.lastAssistantAt < (this.lastMessageAt.get(alarm.live) ?? 0)) return;
      if (ms > 0) {
        this.entries.delete(id);
        this.schedule(id);
        return;
      }
      const replyAt = view.lastAssistantAt;
      if (!this.meetsThreshold(view) || !o.quiescent(id)) return;
      const message: EngineMessage = {
        messageId: randomUUID(), source: 'system', meta: { origin: 'idle-check' },
        content: [{ type: 'text', text: idleCheckText() }],
      };
      // 静止检查可能跨过截止时间，宿主也可能原地更新用量或重排。最后读钟，再认领本次登记。
      const latest = o.advisor(id);
      const live = o.live(id);
      if (!latest || latest.lastAssistantAt !== replyAt || !this.meetsThreshold(latest)) return;
      if (delay(latest, o.now()) !== 0 || live !== alarm.live || this.entries.get(id) !== alarm) return;
      const checked: Checked = { live, active: { messageId: message.messageId, quiet: true } };
      this.entries.set(id, checked);
      void this.send(id, checked, message);
    } catch (error) {
      void this.report(id, error);
    } finally {
      if (this.entries.get(id) === alarm) this.entries.delete(id);
    }
  };

  private async send(id: string, checked: Checked, message: EngineMessage) {
    try {
      const result = await this.options.send(id, message, checked.live);
      if (result.state !== 'started' && result.state !== 'queued') {
        throw fault('CONFLICT', '闲置预压缩检查消息未被接收');
      }
    } catch (error) {
      if (this.entries.get(id) !== checked || !checked.active || checked.active.compact) return;
      checked.active = undefined;
      await this.report(id, error);
    }
  }

  private async report(id: string, error: unknown) {
    try { await this.options.onError(id, error); } catch { /* 后台错误回调失败不产生未捕获的拒绝 */ }
  }

  private canCompact(id: string, entry: Checked) {
    try {
      return this.options.live(id) === entry.live && this.options.quiescent(id);
    } catch (error) {
      void this.report(id, error);
      return false;
    }
  }

  /** 由同一条事件流调用。turn.end 传入已取走的请求，空字符串代表没有指定重点。 */
  onEvent(event: EngineEvent, focus: string | null = null): IdleTurnEnd | undefined {
    if (event.kind !== 'turn.start' && event.kind !== 'turn.end'
      && event.kind !== 'compaction' && event.kind !== 'closed') return;
    const id = event.sessionId;
    const entry = this.entries.get(id);
    if (!entry) return;
    if (event.kind === 'closed') {
      if (!this.options.live(id)) this.forget(id);
      return;
    }
    if ('job' in entry || !entry.active) return;
    const active = entry.active;
    if (event.kind === 'turn.start') {
      if (active.turnId || active.compact || event.data.startedBy !== 'message' || event.turnId !== event.data.turnId
        || !event.data.messageIds.includes(active.messageId)) return;
      if (event.data.messageIds.length !== 1) {
        this.forget(id);
        return;
      }
      active.turnId = event.turnId;
      active.epoch = event.epoch;
      return;
    }
    if (!active.turnId || event.turnId !== active.turnId || event.epoch !== active.epoch) return;
    if (event.kind === 'compaction' && event.data.phase !== 'failed') active.compacted = true;
    if (event.kind !== 'turn.end') return;
    const end: IdleTurnEnd = { quiet: active.quiet, resume: false };
    if (!active.quiet) this.entries.delete(id);
    else if (!active.compact && focus !== null && event.data.outcome === 'ok'
      && !event.data.compacted && !active.compacted && this.canCompact(id, entry)) {
      active.turnId = undefined;
      end.compact = active.compact = { sessionId: id, origin: 'idle', focus };
    } else entry.active = undefined;
    return end;
  }

  /** invoke 不返回 turnId。只允许宿主用本次请求原件绑定已确认属于它的压缩轮。 */
  bindCompact(request: IdleCompactRequest, event: Extract<EngineEvent, { kind: 'compaction' }>) {
    const entry = this.entries.get(request.sessionId);
    if (!entry || 'job' in entry || entry.active?.compact !== request || entry.active.turnId
      || request.sessionId !== event.sessionId || entry.active.epoch !== event.epoch || !event.turnId
      || this.options.live(request.sessionId) !== entry.live
      || event.data.phase !== 'running' || event.data.trigger !== 'manual'
      || (event.data.origin && event.data.origin !== 'idle')) return false;
    entry.active.turnId = event.turnId;
    return true;
  }

  /** 启动被拒绝或驱动只报告压缩终态、没有独立回合时，按请求精确收尾。 */
  finishCompact(request: IdleCompactRequest): IdleTurnEnd | undefined {
    const entry = this.entries.get(request.sessionId);
    if (!entry || 'job' in entry || entry.active?.compact !== request || entry.active.turnId) return;
    entry.active = undefined;
    return { quiet: true, resume: false };
  }
}
