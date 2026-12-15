import type { CompressionProgress, CosyeeUserEvent, Decision, QueueMode, SessionConfig } from '@cosyee/shared';
import { CompactAdvisor, firstThreshold } from './compactAdvisor.js';
import { cleanCompactFocus, precompactChecklist } from './compactChecklist.js';
import type { TurnEndInfo } from './runner.js';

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
  cancel(): void;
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

  constructor(private readonly io: {
    now(): number;
    advisor(id: string): CompactAdvisor;
    decisions(id: string): readonly Decision[];
    idle?(id: string): boolean;
    publish(id: string): void;
  }) {}

  connect(id: string, policy: () => 'host' | 'native'): CompressionPort {
    const advisor = this.io.advisor(id);
    return {
      usage: (used, window, ttlMs) => {
        advisor.observeContext(used, window, ttlMs);
        if (policy() === 'host' && window > 0 && used >= firstThreshold(window)) this.due.add(id);
        else this.due.delete(id);
      },
      assistant: usage => advisor.observeAssistant(usage),
      cancel: () => this.cancel(id),
      checklist: () => {
        if (!this.flows.has(id)) this.show(id, 'threshold', 'check');
        return this.checklist(id);
      },
      request: focus => {
        advisor.request(cleanCompactFocus(focus));
        if (this.issued.has(id)) return 'Compaction scheduled. End your turn now with a one-line status.';
        if (!this.flows.has(id)) this.show(id, this.io.idle?.(id) ? 'idle' : 'request', 'check');
        return this.checklist(id) + '\n\n完成后以一行状态结束本轮。';
      },
      boundary: after => {
        this.due.delete(id);
        advisor.observeCompact();
        this.issued.delete(id);
        const state = this.states.get(id);
        if (!state || state.phase === 'done' || state.phase === 'failed') this.show(id, 'native', 'compact');
        this.update(id, { phase: this.flows.has(id) ? 'restore' : 'done', after });
      },
    };
  }

  checklist(id: string) {
    this.issued.add(id);
    return precompactChecklist(this.io.decisions(id));
  }

  begin(id: string, flow: CompactFlow) {
    if (this.flows.has(id)) throw new Error('会话正在压缩');
    this.flows.set(id, flow);
    const previous = this.states.get(id);
    if (previous?.phase === 'check' && flow.stage === 'compact') {
      this.update(id, { phase: 'compact' });
    } else {
      this.show(id, flow.origin, flow.stage);
    }
  }

  private command(id: string, flow: CompactFlow): string {
    const focus = [this.advisors.get(id)?.takeRequest(), flow.userFocus]
      .map(value => cleanCompactFocus(value ?? '')).filter(Boolean).join(' ');
    flow.stage = 'compact';
    this.update(id, { phase: 'compact' });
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
    const success = info?.compactedInTurn === true;
    const error = info?.interrupted ? '压缩已中断'
      : flow.stage === 'check' ? '整理失败' : '未收到压缩完成信号';
    this.finish(id, success ? undefined : error);
    return { command: null, resume: success && info.ok && !info.interrupted &&
      flow.origin === 'request' && !flow.held.length };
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
    this.io.publish(id);
  }

  private update(id: string, changes: Partial<CompressionProgress>) {
    const state = this.states.get(id);
    if (!state) return;
    this.states.set(id, { ...state, ...changes });
    this.io.publish(id);
  }

  cancel(id: string) {
    this.issued.delete(id);
    this.advisors.get(id)?.cancelRequest();
  }

  finish(id: string, error?: string) {
    this.flows.delete(id);
    this.cancel(id);
    this.update(id, { phase: error ? 'failed' : 'done', error });
  }

  forget(id: string) {
    this.flows.delete(id);
    this.advisors.delete(id);
    this.issued.delete(id);
    this.states.delete(id);
    this.due.delete(id);
  }

  clear() {
    this.flows.clear();
    this.advisors.clear();
    this.issued.clear();
    this.states.clear();
    this.due.clear();
  }
}
