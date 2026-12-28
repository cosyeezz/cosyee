import type { CompressionProgress, CosyeeUserEvent, Decision, QueueMode, SessionConfig } from '@cosyee/shared';
import { CompactAdvisor, firstThreshold } from './compactAdvisor.js';
import { cleanCompactFocus, precompactChecklist } from './compactChecklist.js';
import type { TurnEndInfo } from './runner.js';

/** CLI 进入压缩后没有继续发事件时，最多等待这段时间再中断当前回合。 */
export const COMPACT_TIMEOUT_MS = 5 * 60_000;

/** 宿主暂存、等压缩完成后再投递的用户消息 */
export interface HeldMessage {
  id: string;
  text: string;
  cwd: string;
  config: SessionConfig;
  mode: QueueMode;
  at: number;
  source?: CosyeeUserEvent['source'];
}

/** 进行中的动态压缩流水线（按会话） */
export interface CompactFlow {
  origin: 'request' | 'presend' | 'idle' | 'manual' | 'threshold';
  /** check = 压缩前清单整理轮；compact = /compact 生成摘要轮 */
  stage: 'check' | 'compact';
  /** 只有在工具边界主动暂停的任务才需要在阈值压缩后续跑。 */
  pausedTask?: boolean;
  /** 手动 /compact 附带的用户 focus，在清单轮结束后拼在模型 focus 后面 */
  userFocus?: string;
  /** 闲置预压缩的压缩轮：收尾保持安静（用户插话后置 false） */
  quiet?: boolean;
  startedAt: number;
  cwd: string;
  config: SessionConfig;
  held: HeldMessage[];
}

// 主引擎只需报告真实上下文、请求和原生边界，调度与消息队列由宿主负责。
export interface CompressionPort {
  usage(used: number, window: number, ttlMs?: number): void;
  assistant(usage: Record<string, unknown>): void;
  cancel(reason?: '用户中断' | '回退'): void;
  checklist(): string;
  request(focus: string): string;
  boundary(after?: number): void;
}

export class CompressionHost {
  readonly flows = new Map<string, CompactFlow>();
  readonly advisors = new Map<string, CompactAdvisor>();
  readonly due = new Set<string>();
  private readonly issued = new Set<string>();
  private readonly states = new Map<string, CompressionProgress>();
  private readonly compactTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly timedOut = new Set<string>();
  private readonly settledTurns = new Set<string>();

  markSettled(id: string) { this.settledTurns.add(id); }
  takeSettled(id: string) { return this.settledTurns.delete(id); }

  constructor(private readonly io: {
    now(): number;
    advisor(id: string): CompactAdvisor;
    decisions(id: string): readonly Decision[];
    tasks?(id: string): readonly string[];
    idle?(id: string): boolean;
    publish(id: string): void;
    interrupt?(id: string): void;
    settled?(id: string, flow: CompactFlow): void;
    compactTimeoutMs?: number;
  }) {}

  clearCompactTimer(id: string): void {
    const timer = this.compactTimers.get(id);
    if (timer) clearTimeout(timer);
    this.compactTimers.delete(id);
  }

  private armCompactTimer(id: string): void {
    this.clearCompactTimer(id);
    const timer = setTimeout(() => {
      this.compactTimers.delete(id);
      const state = this.states.get(id);
      if (!state || state.phase !== 'compact' || this.timedOut.has(id)) return;
      this.timedOut.add(id);
      this.update(id, { error: '压缩超时' });
      // 保留 flow 到 turn end，由 manager 统一收尾并投递 held 消息。
      this.io.interrupt?.(id);
    }, this.io.compactTimeoutMs ?? COMPACT_TIMEOUT_MS);
    timer.unref?.();
    this.compactTimers.set(id, timer);
  }

  connect(id: string, policy: () => 'host' | 'native'): CompressionPort {
    const advisor = this.io.advisor(id);
    return {
      usage: (used, window, ttlMs) => {
        advisor.observeContext(used, window, ttlMs);
        if (policy() === 'host' && window > 0 && used >= firstThreshold(window)) this.due.add(id);
        else this.due.delete(id);
      },
      assistant: usage => advisor.observeAssistant(usage),
      cancel: reason => this.cancel(id, reason),
      checklist: () => {
        if (!this.flows.has(id)) this.show(id, 'threshold', 'check');
        return this.checklist(id);
      },
      request: focus => {
        // CLI 可能经 limbo 直接续轮，上一请求的提前收尾标记尚未在轮末消费。
        this.settledTurns.delete(id);
        console.info(`[compact ${id.slice(0, 8)}] 收到请求`);
        advisor.request(cleanCompactFocus(focus));
        if (this.issued.has(id)) return 'Compaction scheduled. End your turn now with a one-line status.';
        if (!this.flows.has(id)) this.show(id, this.io.idle?.(id) ? 'idle' : 'request', 'check');
        return this.checklist(id) + '\n\n完成后以一行状态结束本轮。';
      },
      boundary: after => {
        this.clearCompactTimer(id);
        const timedOut = this.timedOut.has(id);
        if (!this.flows.get(id)?.pausedTask) this.timedOut.delete(id);
        this.due.delete(id);
        advisor.observeCompact();
        this.issued.delete(id);
        const state = this.states.get(id);
        if (!state || state.phase === 'done' || state.phase === 'failed') this.show(id, 'native', 'compact');
        const flow = this.flows.get(id);
        if (!flow) this.logEnd(id);
        this.update(id, { phase: flow ? 'restore' : 'done', after });
        // 主动暂停的任务等到真实轮末再决定是否续跑，避免边界后用户停止仍投递。
        if (!timedOut && flow?.stage === 'check' && !flow.pausedTask) this.io.settled?.(id, flow);
      },
    };
  }

  // CLI 被拦后仍会报告 compacting，随后用无结果的空状态撤销。
  blocked(id: string) {
    const state = this.states.get(id);
    const flow = this.flows.get(id);
    if (state?.phase !== 'compact' || (flow ? flow.stage !== 'check' : state.origin !== 'native')) return;
    this.clearCompactTimer(id);
    this.update(id, { origin: flow?.origin ?? (this.advisors.get(id)?.requested ? 'request' : 'threshold'), phase: 'check' });
  }

  checklist(id: string) {
    this.issued.add(id);
    return precompactChecklist(this.io.decisions(id), this.io.tasks?.(id));
  }

  begin(id: string, flow: CompactFlow) {
    if (this.flows.has(id)) throw new Error('会话正在压缩');
    this.settledTurns.delete(id);
    this.flows.set(id, flow);
    const previous = this.states.get(id);
    if (previous?.phase === 'check' && flow.stage === 'compact') {
      this.update(id, { phase: 'compact' });
    } else {
      this.show(id, flow.origin, flow.stage);
    }
    if (flow.stage === 'compact') {
      this.armCompactTimer(id);
      console.info(`[compact ${id.slice(0, 8)}] 发出 /compact 来源=${flow.origin}`);
    }
  }

  private command(id: string, flow: CompactFlow): string {
    const focus = [this.advisors.get(id)?.takeRequest(), flow.userFocus]
      .map(value => cleanCompactFocus(value ?? '')).filter(Boolean).join(' ');
    flow.stage = 'compact';
    this.update(id, { phase: 'compact' });
    this.armCompactTimer(id);
    console.info(`[compact ${id.slice(0, 8)}] 发出 /compact 来源=${flow.origin}`);
    return focus ? '/compact ' + focus : '/compact';
  }

  // 只有真正进入清单轮才消费标记，后台委派未结束时保留到下一个安全点。
  startDue(id: string, ready: () => boolean, start: () => void): boolean {
    if (!this.due.has(id) || this.flows.has(id) || !ready()) return false;
    start();
    this.due.delete(id);
    return true;
  }

  endStage(id: string, flow: CompactFlow, info: TurnEndInfo | undefined, alive: boolean) {
    if (flow.stage === 'check' && !info?.compactedInTurn && info?.ok && !info.interrupted && alive) {
      return { command: this.command(id, flow), resume: false };
    }
    const success = info?.compactedInTurn === true && (!flow.pausedTask ||
      (alive && info.ok && !info.interrupted && !this.timedOut.has(id)));
    const error = this.timedOut.has(id) ? '压缩超时' : info?.interrupted ? '压缩已中断'
      : flow.stage === 'check' ? '整理失败' : '未收到压缩完成信号';
    this.finish(id, success ? undefined : error);
    return { command: null, ...(flow.pausedTask && !success && { keepHeld: true }),
      resume: success && info.ok && !info.interrupted &&
      (flow.origin === 'request' || flow.pausedTask === true) && !flow.held.length };
  }

  // 仅整理过清单，没有实际压缩，不能向界面发布 done。
  clearCheck(id: string) {
    if (this.flows.has(id) || this.snapshot(id)?.phase !== 'check') return;
    this.cancel(id, '清理');
    this.timedOut.delete(id);
    this.states.delete(id);
    this.io.publish(id);
  }

  dismiss(id: string, waitingOnly = false) {
    const phase = this.snapshot(id)?.phase;
    if (waitingOnly ? phase === 'waiting' : phase === 'done' || phase === 'failed') {
      this.states.delete(id);
      this.io.publish(id);
    }
  }

  snapshot(id: string) { return this.states.get(id); }

  show(id: string, origin: CompressionProgress['origin'], phase: CompressionProgress['phase']) {
    this.states.set(id, { origin, phase, startedAt: this.io.now(), before: this.advisors.get(id)?.used || undefined });
    if (phase === 'compact') this.armCompactTimer(id);
    this.io.publish(id);
  }

  private update(id: string, changes: Partial<CompressionProgress>) {
    const state = this.states.get(id);
    if (!state) return;
    this.states.set(id, { ...state, ...changes });
    this.io.publish(id);
  }

  cancel(id: string, reason: '用户中断' | '回退' | '清理' = '用户中断') {
    if (this.advisors.get(id)?.requested) console.info(`[compact ${id.slice(0, 8)}] 取消：${reason}`);
    this.clearCompactTimer(id);
    this.issued.delete(id);
    this.advisors.get(id)?.cancelRequest();
  }

  private logEnd(id: string, error?: string) {
    const start = this.flows.get(id)?.startedAt ?? this.states.get(id)?.startedAt ?? this.io.now();
    // 借号压缩的错误可能来自外部，不能把原文写进日志。
    const safe = error && /^(压缩超时|压缩已中断|整理失败|整理已中断|未收到压缩完成信号|原生压缩未完成|启动压缩失败|无法启动压缩|服务正在关闭|等待服务重启)$/.test(error);
    const result = error ? (safe ? error : '压缩失败') : '成功';
    console.info(`[compact ${id.slice(0, 8)}] 结束：${result} 用时=${this.io.now() - start}ms`);
  }

  finish(id: string, error?: string) {
    this.logEnd(id, error);
    this.flows.delete(id);
    this.cancel(id, '清理');
    this.timedOut.delete(id);
    this.update(id, { phase: error ? 'failed' : 'done', error });
  }

  forget(id: string) {
    this.cancel(id, '清理');
    this.flows.delete(id);
    this.settledTurns.delete(id);
    this.advisors.delete(id);
    this.states.delete(id);
    this.due.delete(id);
    this.timedOut.delete(id);
  }

  clear() {
    for (const id of this.compactTimers.keys()) this.clearCompactTimer(id);
    this.flows.clear();
    this.advisors.clear();
    this.issued.clear();
    this.states.clear();
    this.due.clear();
    this.timedOut.clear();
    this.settledTurns.clear();
  }
}
