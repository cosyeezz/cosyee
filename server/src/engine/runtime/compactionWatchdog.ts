import type { EngineCompaction } from '@cosyee/shared';
import { fault } from '../contract.js';

/** 压缩进入 running 后最多等待这段时间，超时发布 failed 并中断仍在进行的回合。 */
export const COMPACT_TIMEOUT_MS = 10 * 60_000;

export interface CompactionWatchdogHandlers {
  publish(data: EngineCompaction): void;
  currentTurnId(): string | undefined;
  interrupt(turnId: string): void;
}

/** 按会话跟踪压缩周期；同一周期重复 running 不重新计时，超时后的迟到终态丢弃。 */
export class CompactionWatchdog {
  private timer?: ReturnType<typeof setTimeout>;
  private cycle?: { trigger: EngineCompaction['trigger']; turnId?: string };
  private timedOut = false;

  constructor(
    private readonly handlers: CompactionWatchdogHandlers,
    private readonly timeoutMs = COMPACT_TIMEOUT_MS,
  ) {}

  running(trigger: EngineCompaction['trigger']) {
    if (this.timer) return;
    this.timedOut = false;
    this.cycle = { trigger, turnId: this.handlers.currentTurnId() };
    this.timer = setTimeout(() => this.timeout(), this.timeoutMs);
    this.timer.unref?.();
  }

  /** 返回是否应发布这条 done/failed；已超时周期的迟到终态返回 false 并结束周期。 */
  terminal(): boolean {
    if (this.timedOut) {
      this.timedOut = false;
      this.cycle = undefined;
      return false;
    }
    this.clearTimer();
    this.cycle = undefined;
    return true;
  }

  reset() {
    this.clearTimer();
    this.cycle = undefined;
    this.timedOut = false;
  }

  private clearTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private timeout() {
    const cycle = this.cycle;
    this.timer = undefined;
    if (!cycle) return;
    this.timedOut = true;
    this.handlers.publish({
      phase: 'failed', trigger: cycle.trigger, error: fault('TIMEOUT', '压缩超时').error,
    });
    if (cycle.turnId !== undefined && this.handlers.currentTurnId() === cycle.turnId) {
      this.handlers.interrupt(cycle.turnId);
    }
  }
}
