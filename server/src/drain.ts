// 服务端排空控制器：服务计划重启前编排主会话与委派任务在安全点停下，记录状态供重启后自动续接。
import type { DrainSessionsResult, SessionDrainOutcome } from './claude/manager.js';

export const DEFAULT_DRAIN_TIMEOUT_MS = 180_000;

export type DrainSessionOutcome = SessionDrainOutcome;

export interface DrainManager {
  setHoldForRestart(enabled: boolean): void;
  drainSessions(opts?: { timeoutMs?: number }): Promise<DrainSessionsResult>;
  cancelDrainSessions(): void;
}

export interface DrainDelegates {
  drain(opts: { timeoutMs: number }): Promise<unknown>;
  cancelDrain(): void;
}

export interface DrainControllerDeps {
  manager: DrainManager;
  delegates?: DrainDelegates;
  /** 当前时间函数（测试可注入），默认 Date.now */
  now?: () => number;
}

export interface DrainBeginOptions {
  initiator?: string;
  timeoutMs?: number;
}

export type DrainPhase = 'idle' | 'draining' | 'drained';

export interface DrainReport {
  reason: string;
  initiator?: string;
  sessions: Record<string, DrainSessionOutcome>;
  delegates: unknown;
  timedOut: boolean;
  cancelled?: boolean;
  durationMs: number;
}

export interface DrainState {
  active: boolean;
  phase: DrainPhase;
  reason?: string;
  initiator?: string;
  startedAt?: number;
  deadlineAt?: number;
  finishedAt?: number;
  report?: DrainReport;
}

export type DrainStateListener = (state: DrainState) => void;

interface ActiveRun {
  promise: Promise<DrainReport>;
  cancelled: boolean;
}

function delegatesTimedOut(report: unknown): boolean {
  if (!report || typeof report !== 'object') return false;
  const r = report as Record<string, unknown>;
  if (r.timedOut === true) return true;
  if (Array.isArray(r.forced) && r.forced.length > 0) return true;
  return false;
}

export class DrainController {
  private readonly manager: DrainManager;
  private readonly delegates?: DrainDelegates;
  private readonly now: () => number;
  private readonly listeners = new Set<DrainStateListener>();
  private _state: DrainState = { active: false, phase: 'idle' };
  private currentRun: ActiveRun | null = null;

  constructor(deps: DrainControllerDeps) {
    this.manager = deps.manager;
    this.delegates = deps.delegates;
    this.now = deps.now ?? Date.now;
  }

  /** 当前是否处于排空状态（draining 或 drained，直到进程退出或 cancel） */
  get active(): boolean {
    return this._state.active;
  }

  /** 当前排空状态快照 */
  get state(): DrainState {
    return this.snapshot();
  }

  /** 订阅状态变化；返回取消订阅函数 */
  onChange(listener: DrainStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * 开始排空：先开启主会话 hold，再并行排空主会话与委派任务；全部就绪或超时后 resolve。
   * 重复调用返回同一个 Promise（直到 cancel() 放弃排空）。
   */
  begin(reason: string, opts?: DrainBeginOptions): Promise<DrainReport> {
    if (this.currentRun) return this.currentRun.promise;

    const timeoutMs = Math.max(0, opts?.timeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS);
    const startedAt = this.now();
    const initiator = opts?.initiator;

    this.setState({
      active: true,
      phase: 'draining',
      reason,
      ...(initiator !== undefined ? { initiator } : {}),
      startedAt,
      deadlineAt: startedAt + timeoutMs,
    });

    const run: ActiveRun = {
      promise: null as unknown as Promise<DrainReport>,
      cancelled: false,
    };

    // 开始时先打开 hold，阻止新消息/新会话启动
    this.manager.setHoldForRestart(true);

    const sessionsP = this.manager.drainSessions({ timeoutMs });
    const delegatesP = this.delegates ? this.delegates.drain({ timeoutMs }) : Promise.resolve(null);

    run.promise = Promise.all([sessionsP, delegatesP]).then(([sessionsRes, delegatesRes]) => {
      const finishedAt = this.now();
      const durationMs = Math.max(0, finishedAt - startedAt);
      const timedOut = !run.cancelled && (sessionsRes.timedOut || delegatesTimedOut(delegatesRes));
      const report: DrainReport = {
        reason,
        ...(initiator !== undefined ? { initiator } : {}),
        sessions: { ...sessionsRes.sessions },
        delegates: delegatesRes,
        timedOut,
        ...(run.cancelled ? { cancelled: true } : {}),
        durationMs,
      };
      if (!run.cancelled && this.currentRun === run) {
        this.setState({
          active: true,
          phase: 'drained',
          reason,
          ...(initiator !== undefined ? { initiator } : {}),
          startedAt,
          deadlineAt: startedAt + timeoutMs,
          finishedAt,
          report,
        });
      }
      return report;
    });

    this.currentRun = run;
    return run.promise;
  }

  /** 放弃排空，恢复正常（关 hold、放行 held 消息与被压住的续轮、委派 cancelDrain） */
  cancel(): void {
    if (!this.currentRun && !this._state.active) return;
    if (this.currentRun) {
      this.currentRun.cancelled = true;
      this.currentRun = null;
    }
    this.manager.cancelDrainSessions();
    this.manager.setHoldForRestart(false);
    this.delegates?.cancelDrain();
    this.setState({ active: false, phase: 'idle' });
  }

  private snapshot(): DrainState {
    const s = this._state;
    return {
      ...s,
      ...(s.report ? { report: { ...s.report, sessions: { ...s.report.sessions } } } : {}),
    };
  }

  private setState(next: DrainState): void {
    this._state = next;
    if (this.listeners.size === 0) return;
    const snap = this.snapshot();
    for (const fn of [...this.listeners]) {
      try {
        fn(snap);
      } catch { /* 单个订阅者异常不影响状态广播 */ }
    }
  }
}
