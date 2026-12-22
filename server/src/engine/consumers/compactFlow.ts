import { randomUUID } from 'node:crypto';
import {
  AUTO_CONTINUE_TEXT, DEFAULT_PROMPT_COUNTDOWN, type CompressionProgress, type EngineCompaction,
  type EngineEvent, type EngineMessage, type EngineTurn, type EngineTurnEnd, type PromptReply, type SendResult,
} from '@cosyee/shared';
import { firstThreshold, type CompactAdvisor } from '../../claude/compactAdvisor.js';
import { cleanCompactFocus } from '../../claude/compactChecklist.js';
import type { CompactCostEstimate } from '../../claude/compactCost.js';
import { EngineFault, fault, type CosyeeToolCall } from '../contract.js';
import type { DecisionHost } from '../host/decisions.js';
import { COMPACT_TIMEOUT_MS } from '../runtime/compactionWatchdog.js';
import type { SessionCards } from './cards.js';

type Origin = CompressionProgress['origin'];
type Choice = Extract<PromptReply, { kind: 'compactChoice' }>['choice'];
type Block = 'quota' | 'restart' | 'shutdown' | 'switch';
type Decisions = Pick<DecisionHost, 'compactContext' | 'request_compaction' | 'takeCompactRequest'
  | 'markCompacted' | 'resetCycle'>;

/** 同步提交队列变更，实际投递由 runtime 串行执行。只操作本会话 held(compact)。 */
export interface CompactHeld {
  /** 未受理的条目只暂存，不可投递或恢复。同 ID 覆写、撤回使旧票据失效。 */
  hold(message: EngineMessage, replaceId?: string, provisional?: string): void;
  /** 仅匹配当前票据时确认或撤回，已撤销、已覆盖均不操作。 */
  settle(messageId: string, provisional: string, accepted: boolean): void;
  take(messageId: string): EngineMessage | undefined;
  any(exceptId?: string): boolean;
  /** 排队的手动命令必须留给下一次出队或撤回，不能把它当普通正文投递。 */
  release(to: 'send' | 'restart', exceptId?: string): void;
}

export interface CompactFlowOptions {
  decisions: Decisions;
  cards: Pick<SessionCards, 'compact' | 'reply'>;
  advisor: Pick<CompactAdvisor, 'used' | 'ttlMs' | 'cacheExpired' | 'shouldPreCompact'
    | 'observeCompact' | 'observeContext' | 'reminder'>;
  held: CompactHeld;
  /** pending 包括已入普通队列、尚未开轮的用户消息。blocked 时由对应宿主接管新发送。 */
  state(): { busy: boolean; pending: boolean; hostThreshold: boolean; canReset: boolean;
    resetPending: boolean; blocked?: Block };
  send(message: EngineMessage): Promise<SendResult>;
  /** turn 等合成轮正常结束，events 等不产生回合的压缩 RPC 返回。两者都必须收到 done。 */
  mode: 'turn' | 'events';
  invokeCompact(focus: string, signal: AbortSignal): Promise<unknown>;
  interrupt(turnId?: string): void | Promise<unknown>;
  /** 有 runtime 看门狗时，running 到终态之间由它独占中断。 */
  runtimeWatchdog?: boolean;
  estimate(usedTokens: number, ttlMs: number): CompactCostEstimate;
  /** 宿主从 runtime 取批次，确认交接启动后只移除该批次，取消后不得提交。 */
  handoff(o: { record: false; signal: AbortSignal }): Promise<{ ok: true } | { ok: false; error: string }>;
  progress(value?: CompressionProgress): void;
  error(message: string): void;
  reminder?(text: string): void;
  countdown?(): number;
  now?(): number;
}

type Stage = 'ordinary' | 'idle' | 'check' | 'compact' | 'card' | 'handoff' | 'native';
interface Admission {
  triggerId?: string;
  token: string;
  resolve(value: true): void;
  reject(error: unknown): void;
}

interface Step {
  stage: Stage;
  origin: Origin;
  turnId?: string;
  messageId?: string;
  userFocus?: string;
  cardId?: string;
  controller?: AbortController;
  quiet?: boolean;
  issued?: boolean;
  requested?: boolean;
  admission?: Admission;
  manualCovered?: boolean;
  accepted?: boolean;
  end?: EngineTurnEnd;
  stopping?: { message: string; timedOut: boolean };
  focus?: string | null;
  boundary?: EngineCompaction['phase'];
  nativeCycle?: symbol;
}

const owners = new WeakMap<Decisions, Set<string>>();
const STOP_WAIT_MS = 5_000;
const beforeSuffix = '\n\n上下文已到压缩线，先执行清单，然后立刻调用 request_compaction 并结束本轮。';

/** Agy 的原生回落可以只有 done。缺少可区分的边界信息时，重复终态不另开周期。 */
function newAutoBoundary(previous: EngineCompaction, data: EngineCompaction) {
  if (previous.phase !== 'done' && data.phase !== 'running') return false;
  if (data.startedAt != null && previous.startedAt != null) return data.startedAt > previous.startedAt;
  if (data.phase === 'running') return true;
  return data.phase === 'done' && previous.beforeTokens != null && previous.afterTokens != null &&
    data.beforeTokens != null && data.afterTokens != null &&
    (previous.beforeTokens !== data.beforeTokens || previous.afterTokens !== data.afterTokens);
}

function manualFocus(message: EngineMessage) {
  const part = message.content[0];
  if (message.content.length !== 1 || part.type !== 'text') return;
  const match = /^\/compact(?:\s+([\s\S]*))?$/.exec(part.text.trim());
  return match && cleanCompactFocus(match[1] ?? '');
}

function systemMessage(text: string, origin: 'compact-check' | 'idle-check' | 'continue'): EngineMessage {
  return { messageId: randomUUID(), source: 'system', content: [{ type: 'text', text }], meta: { origin } };
}

/** 每个纪要宿主的同一会话只有一个消费者。异步回调只对创建它的阶段生效。 */
export class CompactFlow {
  private current?: Step;
  private manualId?: string;
  private progress?: CompressionProgress;
  private due = false;
  private requireRunning = false;
  private lastAuto?: EngineCompaction;
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private epoch?: string;
  private seq = -1;

  constructor(private readonly id: string, private readonly io: CompactFlowOptions) {
    const ids = owners.get(io.decisions) ?? new Set<string>();
    if (ids.has(id)) throw fault('CONFLICT', '会话正在压缩');
    ids.add(id);
    owners.set(io.decisions, ids);
  }

  get busy() {
    const step = this.current;
    return !!this.manualId || !!step && (step.stage !== 'ordinary' || !!step.issued || !!step.boundary || !!step.stopping);
  }

  get quiet() { return this.current?.quiet === true; }
  snapshot() { return this.progress && { ...this.progress }; }

  private publish(value?: CompressionProgress) {
    this.progress = value;
    this.io.progress(this.snapshot());
  }

  private show(origin: Origin, phase: CompressionProgress['phase']) {
    this.publish({ origin, phase, startedAt: this.io.now?.() ?? Date.now(), before: this.io.advisor.used || undefined });
  }

  /** 调用方必须 await。true 表示已受理，false 交还路由，拒绝时由发起者恢复草稿。 */
  async beforeSend(message: EngineMessage): Promise<boolean> {
    if (this.closed || message.source === 'system') return false;
    const state = this.io.state();
    if (state.blocked) return false;
    const step = this.current;
    if (step && ['card', 'handoff', 'check', 'compact'].includes(step.stage)) {
      this.io.held.hold(message);
      return true;
    }
    if (step?.stage === 'idle') step.quiet = false;
    if (this.progress?.phase === 'done' || this.progress?.phase === 'failed') this.publish();
    const focus = manualFocus(message);
    if (focus != null) {
      if (step || state.busy) {
        this.io.held.hold(message, this.manualId);
        this.manualId = message.messageId;
        if (step) step.manualCovered = false;
        this.show('manual', 'waiting');
      } else {
        return this.submit('manual', focus);
      }
      return true;
    }
    const first = message.content[0];
    if (step?.stopping) {
      this.io.held.hold(message);
      return true;
    }
    if (step || this.manualId || state.busy || first?.type === 'text' && first.text.trimStart().startsWith('/')
        || !this.io.advisor.shouldPreCompact(state.resetPending)) return false;
    if (!this.io.advisor.cacheExpired) return this.submit('presend', undefined, message);
    const card: Step = { stage: 'card', origin: 'presend' };
    this.current = card;
    try {
      this.io.held.hold(message);
    } catch (error) {
      this.current = undefined;
      throw error;
    }
    if (this.current === card) this.open(card);
    return true;
  }

  withdraw(messageId: string) {
    if (this.closed || this.io.state().blocked) return;
    const item = this.io.held.take(messageId);
    if (messageId === this.manualId) {
      this.manualId = undefined;
      if (this.progress?.phase === 'waiting') this.publish();
    } else if (this.current?.stage === 'card' && !this.io.held.any()) {
      this.finish(this.current);
    }
    return item;
  }

  choose(id: string, choice: Choice) {
    if (this.current?.cardId !== id) return Promise.resolve({ ok: false, reason: 'stale' });
    return this.io.cards.reply(id, { kind: 'compactChoice', choice });
  }

  private open(step: Step) {
    try {
      const { used, ttlMs } = this.io.advisor;
      const cost = this.io.estimate(used, ttlMs);
      const seconds = Math.max(0, Math.round(this.io.countdown?.() ?? DEFAULT_PROMPT_COUNTDOWN.intentSeconds));
      const at = this.io.now?.() ?? Date.now();
      if (this.current !== step) return;
      step.cardId = randomUUID();
      void this.io.cards.compact({
        kind: 'compact', id: step.cardId, at, seconds, deadline: seconds ? at + seconds * 1000 : null,
        held: false, usedTokens: used, ...cost,
      }).then(choice => {
        if (!this.live(step)) return;
        step.cardId = undefined;
        if (choice === 'direct') this.compact('presend', '');
        else if (choice === 'check') this.check('presend');
        else if (choice === 'handoff') return this.handoff(step);
        else this.finish(step);
      }).catch(error => this.fail(step, error));
    } catch (error) {
      this.fail(step, error);
    }
  }

  private async handoff(card: Step) {
    const controller = new AbortController();
    const step: Step = { stage: 'handoff', origin: card.origin, controller };
    this.current = step;
    try {
      const result = await this.io.handoff({ record: false, signal: controller.signal });
      if (!result.ok) throw new Error(result.error);
      if (this.live(step)) this.finish(step);
    } catch (error) {
      if (!this.live(step)) return;
      const detail = error instanceof Error ? error.message : String(error);
      this.io.error('新会话交接启动失败，改为直接发送：' + detail);
      this.finish(step);
    }
  }

  /** 文案与到点资格由闲置看门狗提供。宿主在处理轮末通知前读取 quiet。 */
  startIdle(text: string) {
    if (this.closed || this.current || this.manualId || this.io.held.any()) return false;
    const state = this.io.state();
    if (state.busy || state.pending || state.blocked) return false;
    const step: Step = { stage: 'idle', origin: 'idle', quiet: true };
    this.current = step;
    this.sendCheck(step, systemMessage(text, 'idle-check'));
    return true;
  }

  /** 与真实工具共用同一份清单周期和请求槽。子代理的错误文案由 DecisionHost 生成。 */
  requestCompaction(call: CosyeeToolCall) {
    const step = this.current;
    if (!step?.turnId || !this.live(step) || call.sessionId !== this.id || step.end ||
        (call.turnId && step.turnId !== call.turnId) || !['ordinary', 'check', 'idle'].includes(step.stage)) {
      throw fault('CONFLICT', '当前回合不能请求压缩');
    }
    const result = this.io.decisions.request_compaction(call);
    if (!result.isError && !step.requested) {
      step.requested = true;
      if (!step.issued && !step.boundary) this.show(step.origin, 'check');
      step.issued = true;
    }
    return result;
  }

  compactContext(phase: 'before' | 'after') {
    if (this.closed) return null;
    if (phase === 'before') {
      const step = this.current;
      if (!step || step.end || step.issued || step.stage !== 'ordinary' || !this.live(step)) return null;
      step.issued = true;
      this.show('threshold', 'check');
    }
    return this.io.decisions.compactContext({ sessionId: this.id, phase });
  }

  /** 只有空闲手动命令和无卡预检的原调用尚未受理。卡片与已排队输入已确认。 */
  private submit(origin: 'manual' | 'presend', userFocus?: string, trigger?: EngineMessage) {
    return new Promise<true>((resolve, reject) => {
      this.check(origin, userFocus, { triggerId: trigger?.messageId, token: randomUUID(), resolve, reject }, trigger);
    });
  }

  private admit(step: Step, failure?: { error: unknown }) {
    const entry = step.admission;
    if (!entry) return;
    step.admission = undefined;
    if (entry.triggerId && !failure) {
      try {
        this.io.held.settle(entry.triggerId, entry.token, true);
      } catch (error) {
        failure = { error };
      }
    }
    if (!failure) {
      // 中断后仍可能有旧命令等待。新命令真正受理后才覆盖它。
      if (step.origin === 'manual' && this.manualId) this.takeManual();
      return entry.resolve(true);
    }
    entry.reject(failure.error);
    if (entry.triggerId) {
      try {
        this.io.held.settle(entry.triggerId, entry.token, false);
      } catch (error) {
        // 写入失败仍保持未受理状态，禁止 release 和重启恢复投递。
        this.report(error);
      }
    }
  }

  private check(origin: 'manual' | 'threshold' | 'presend', userFocus?: string,
      admission?: Admission, trigger?: EngineMessage) {
    const step: Step = { stage: 'check', origin, userFocus, issued: true, admission };
    this.current = step;
    try {
      if (trigger) this.io.held.hold(trigger, undefined, admission!.token);
      if (!this.live(step)) return;
      this.show(origin, 'check');
      if (!this.live(step)) return;
      // compactContext 同时在 DecisionHost 标记清单已发。主动整理没有 PreCompact 专用尾句。
      const text = this.io.decisions.compactContext({ sessionId: this.id, phase: 'before' });
      if (!text) throw fault('INTERNAL', '无法启动压缩');
      if (!this.live(step)) return;
      this.sendCheck(step, systemMessage(text.endsWith(beforeSuffix) ? text.slice(0, -beforeSuffix.length) : text,
        'compact-check'));
    } catch (error) {
      this.fail(step, error);
    }
  }

  private sendCheck(step: Step, message: EngineMessage) {
    step.messageId = message.messageId;
    this.arm(step);
    try {
      void this.io.send(message).then(result => {
        if (step.turnId || !this.live(step)) return;
        if (result.state === 'duplicate') this.fail(step, fault('CONFLICT', '无法启动压缩'));
        else this.admit(step);
      }).catch(error => {
        if (!step.turnId) this.fail(step, error);
      });
    } catch (error) {
      this.fail(step, error);
    }
  }

  private compact(origin: Origin, focus: string, quiet?: boolean) {
    const controller = new AbortController();
    const step: Step = { stage: 'compact', origin, controller, quiet };
    this.current = step;
    this.due = false;
    if (this.progress?.phase === 'check') this.publish({ ...this.progress, origin, phase: 'compact' });
    else this.show(origin, 'compact');
    if (!this.live(step)) return;
    this.arm(step);
    try {
      void this.io.invokeCompact(focus, controller.signal).then(() => {
        if (!this.live(step)) return;
        step.accepted = true;
        this.settle(step);
      }).catch(error => this.fail(step, error));
    } catch (error) {
      this.fail(step, error);
    }
  }

  /** 单一实时事件流。按调用订阅时用原始 signal 关联无回合事件，不能临时取当前 signal。 */
  onEvent(event: EngineEvent, owner?: AbortSignal) {
    if (this.closed || event.sessionId !== this.id) return;
    if (owner && owner !== this.current?.controller?.signal) return;
    this.epoch ??= event.epoch;
    if (event.epoch !== this.epoch || event.seq <= this.seq) return;
    this.seq = event.seq;
    switch (event.kind) {
      case 'closed':
        this.cancel('exit');
        return;
      case 'snapshot':
      case 'turn.start':
      case 'turn.end':
      case 'compaction':
      case 'context':
        break;
      default: return;
    }
    const state = this.io.state();
    if (state.blocked) {
      this.cancel(state.blocked);
      return;
    }
    const step = this.current;
    if (step?.stopping && event.kind !== 'turn.end') return;
    if (event.kind === 'snapshot') {
      if (event.data.state.turn) this.start(event.data.state.turn);
    } else if (event.kind === 'turn.start') {
      this.start(event.data);
    } else if (event.kind === 'context') {
      if (event.turnId && event.turnId !== step?.turnId) return;
      const { usedTokens: used, windowTokens: window } = event.data;
      if (used == null || window == null || !Number.isFinite(used) || !Number.isFinite(window) ||
          used <= 0 || window <= 0) return;
      this.io.advisor.observeContext(used, window);
      this.due = state.hostThreshold && used >= firstThreshold(window);
      if (!this.busy && !this.due && this.io.reminder) {
        const text = this.io.advisor.reminder();
        if (text) this.io.reminder(text);
      }
    } else if (event.kind === 'compaction') {
      if (event.turnId && event.turnId !== step?.turnId) return;
      this.boundary(event.data, !!owner);
    } else if (step?.turnId && step.turnId === event.turnId && !step.end) {
      step.end = { outcome: event.data.outcome, compacted: event.data.compacted };
      if (step.stage !== 'compact') step.focus = this.io.decisions.takeCompactRequest(this.id);
      if (step.stopping) return this.finish(step, step.stopping.message);
      this.settle(step);
    }
  }

  private start(turn: EngineTurn) {
    const step = this.current;
    if (!step) {
      this.current = { stage: 'ordinary', origin: 'request', turnId: turn.turnId };
    } else if (!step.turnId) {
      if (step.stage === 'compact' && this.io.mode === 'turn' && turn.startedBy === 'engine' && !turn.messageIds.length) {
        step.turnId = turn.turnId;
      } else if (step.messageId && turn.messageIds.includes(step.messageId)) {
        step.turnId = turn.turnId;
        if (step.origin === 'threshold') this.due = false;
        this.disarm();
        // runtime 的匹配 turn.start 是交付证明，可能早于 send 返回。
        this.admit(step);
      }
    }
  }

  private boundary(data: EngineCompaction, scoped: boolean) {
    let step = this.current;
    if (step?.stage === 'compact') {
      if (data.trigger !== 'manual' || (this.io.mode === 'turn' && !step.turnId)) return;
      // 无 turnId 的旧调用被打断后，不能把游离终态认作下一次调用的完成。
      if (this.requireRunning && !scoped && data.phase !== 'running') return;
      this.requireRunning = false;
      if (step.boundary === 'done' || step.boundary === data.phase) return;
    } else {
      if (data.trigger !== 'auto' || (step && !step.turnId && step.stage !== 'native')) return;
      const previous = this.lastAuto;
      if (step?.boundary === 'running') {
        if (data.phase === 'running') return;
        if (data.startedAt != null && previous?.startedAt != null && data.startedAt !== previous.startedAt) return;
      } else if (!step || step.boundary === 'done') {
        if (data.phase === 'failed' || (previous && !newAutoBoundary(previous, data))) return;
      }
      this.lastAuto = step?.boundary === 'running' && previous?.startedAt != null
        ? { ...data, startedAt: previous.startedAt } : data;
      if (!step) step = this.current = { stage: 'native', origin: 'native' };
      // 观测去重后才分配身份。running 与它的终态共用，单独的 done 自成周期。
      if (step.boundary !== 'running') step.nativeCycle = Symbol();
    }
    step.boundary = data.phase;
    if (data.phase === 'running') {
      if (this.io.runtimeWatchdog) this.disarm();
      else this.arm(step);
      if (this.progress?.phase !== 'compact') {
        const origin = step.stage === 'ordinary' && !step.requested ? 'native' : step.origin;
        this.show(origin, 'compact');
      }
      return;
    }
    if (data.phase === 'failed') {
      const fallback = data.trigger === 'auto' ? '原生压缩未完成' : '未收到压缩完成信号';
      if (data.error?.code === 'TIMEOUT') this.stop(step, '压缩超时', 'runtime');
      else if (step.turnId && !step.end) this.stop(step, data.error?.message || fallback);
      else this.finish(step, data.error?.message || fallback);
      return;
    }
    // 回调可同步在同一 Step 开启下一周期。先结清旧计时和标记，保留手动调用的超时上限。
    const cycle = step.nativeCycle;
    if (cycle) this.disarm();
    this.due = false;
    const origin = step.stage === 'ordinary' && !step.requested ? 'native' : step.origin;
    step.issued = step.requested = false;
    step.manualCovered = !!this.manualId;
    // 已确认的边界各记一次。先清宿主清单标记，让顾问回调里的新请求能取新清单。
    this.io.decisions.markCompacted(this.id);
    this.io.advisor.observeCompact();
    if (!this.sameCycle(step, cycle)) return;
    if (this.progress?.phase !== 'compact') {
      this.show(origin, 'compact');
      if (!this.sameCycle(step, cycle)) return;
    }
    this.publish({ ...this.progress!, phase: 'restore', before: data.beforeTokens ?? this.progress?.before,
      after: data.afterTokens ?? undefined });
    if (!this.sameCycle(step, cycle)) return;
    if (step.stage === 'compact') this.arm(step);
    this.settle(step);
  }

  private sameCycle(step: Step, cycle: symbol | undefined) {
    return this.live(step) && step.nativeCycle === cycle;
  }

  private settle(step: Step) {
    if (!this.live(step)) return;
    if (step.stage === 'native') {
      if (step.manualCovered) this.takeManual();
      return this.finish(step);
    }
    if (step.end && step.end.outcome !== 'ok') {
      const interrupted = step.end.outcome === 'interrupted';
      this.finish(step, interrupted ? '压缩已中断' : step.stage === 'check' ? '整理失败' : '未收到压缩完成信号');
      return;
    }
    if (step.stage === 'compact') {
      if (!step.accepted || step.boundary !== 'done' || (this.io.mode === 'turn' && !step.end)) return;
      this.finish(step, undefined, step.origin === 'request');
      return;
    }
    if (!step.end) return;
    if (step.boundary === 'running' || (step.end.compacted && step.boundary !== 'done')) {
      // 终态可能晚于 turn.end。已报告压缩时不再发第二个命令。
      if (!this.io.runtimeWatchdog || !step.boundary) this.arm(step);
      return;
    }
    const requested = step.focus != null;
    if (step.boundary === 'done') {
      // 真实边界只满足此前的等待命令，不能吞掉边界之后才到达的新命令。
      if (step.manualCovered) this.takeManual();
      return this.finish(step, undefined, step.stage === 'ordinary' && requested);
    }
    const manual = this.takeManual();
    if (this.manualId) return this.finish(step, '无法启动压缩');
    if (step.stage === 'check' || requested) {
      if (step.stage === 'ordinary' && !step.requested) this.show('request', 'check');
      if (!this.live(step)) return;
      const focus = [step.focus, step.userFocus ?? manual].map(part => cleanCompactFocus(part ?? ''))
        .filter(Boolean).join(' ');
      this.compact(step.origin, focus, step.quiet);
    } else if (manual != null) {
      this.check('manual', manual);
    } else if (step.stage === 'ordinary' && this.due && this.thresholdReady()) {
      this.check('threshold');
    } else {
      this.current = undefined;
      if (step.issued) {
        this.io.decisions.resetCycle(this.id);
        this.publish();
      }
    }
  }

  private thresholdReady() {
    const state = this.io.state();
    return state.hostThreshold && state.canReset;
  }

  private takeManual() {
    const id = this.manualId;
    if (!id) return;
    try {
      const item = this.io.held.take(id);
      if (this.manualId === id) this.manualId = undefined;
      return item && manualFocus(item);
    } catch (error) {
      // runtime 未提交出队，保留原 ID 供撤回或下一轮重试。
      this.report(error);
    }
  }

  private live(step: Step) {
    if (this.closed || this.current !== step || step.stopping) return false;
    const blocked = this.io.state().blocked;
    if (blocked) this.cancel(blocked);
    return !blocked;
  }

  private arm(step: Step) {
    if (this.timer) return;
    const timer = setTimeout(() => {
      if (this.timer !== timer || !this.live(step)) return;
      this.stop(step, '压缩超时', 'local');
    }, COMPACT_TIMEOUT_MS);
    timer.unref?.();
    this.timer = timer;
  }

  private disarm() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** interrupt 完成只代表中断已请求。仅匹配轮末可放行给原驱动，失联时转重启。 */
  private stop(step: Step, error: string, timeout?: 'local' | 'runtime') {
    if (step.stopping || this.current !== step) return;
    step.stopping = { message: error, timedOut: !!timeout };
    this.disarm();
    step.controller?.abort();
    if (this.current !== step) return;
    if (timeout === 'local' && !step.end) {
      try {
        void Promise.resolve(this.io.interrupt(step.turnId)).catch(e => {
          if (this.current === step) this.report(e);
        });
      } catch (e) {
        this.report(e);
      }
    }
    if (this.current !== step) return;
    if (step.end || !step.turnId) {
      this.finish(step, error, false, step.end ? undefined : 'unconfirmed');
      return;
    }
    const timer = setTimeout(() => {
      if (this.current !== step || this.timer !== timer) return;
      const blocked = this.io.state().blocked;
      if (blocked) this.cancel(blocked);
      else this.finish(step, error, false, 'unconfirmed');
    }, STOP_WAIT_MS);
    timer.unref?.();
    this.timer = timer;
    if (this.progress && this.progress.phase !== 'waiting') this.publish({ ...this.progress, error });
  }

  private report(error: unknown) {
    this.io.error(error instanceof EngineFault ? error.message : '压缩失败');
  }

  private fail(step: Step, error: unknown) {
    if (!this.live(step)) return;
    const pending = !!step.admission;
    const message = step.stage === 'compact' && step.origin !== 'presend' ? '启动压缩失败' : '无法启动压缩';
    if (step.turnId && !step.end) this.stop(step, message);
    else this.finish(step, message, false, undefined, { error });
    if (!pending) this.report(error);
  }

  private finish(step: Step, error?: string, resume = false, reason?: Block | 'exit' | 'unconfirmed',
      rejection?: { error: unknown }) {
    if (this.current !== step) return;
    this.current = undefined;
    this.disarm();
    if (step.admission) this.admit(step, rejection ?? {
      error: fault(step.stopping?.timedOut ? 'TIMEOUT' : 'CANCELLED', error ?? '压缩已中断'),
    });
    if (error && step.stage === 'compact' && this.io.mode === 'events' && step.boundary !== 'done') {
      this.requireRunning = true;
    }
    if (error && step.stage !== 'compact' && !step.boundary && step.end?.compacted) {
      // 只有轮末提示、未收到预期自动边界时，后到的无轮号 done 不能自立为新周期。
      this.lastAuto = { trigger: 'auto', phase: 'failed' };
    }
    if (error) step.controller?.abort();
    if (step.cardId) {
      // SessionCards.cancel 会清掉其它问题。先使回调失效，再只关闭自己的卡。
      void this.io.cards.reply(step.cardId, { kind: 'compactChoice', choice: 'check' }).catch(e => this.report(e));
    }
    if (reason !== 'quota') {
      if (!step.end && step.turnId && step.stage !== 'compact') this.io.decisions.takeCompactRequest(this.id);
      if (step.boundary === 'done' ? step.issued
        : error && step.stage !== 'card' && step.stage !== 'handoff') {
        this.io.decisions.resetCycle(this.id);
      }
    }
    if (this.progress && !['done', 'failed', 'waiting'].includes(this.progress.phase)) {
      this.publish({ ...this.progress, phase: error ? 'failed' : 'done', error });
    }
    const state = this.io.state();
    const blocked = state.blocked ?? reason ?? (this.closed ? 'shutdown' : undefined);
    if (blocked === 'quota') return;
    // 排队命令独立于失败回合的模型请求。中断或失联后仍由用户撤回或等下个安全轮末。
    if (this.manualId && (!blocked || blocked === 'unconfirmed')) {
      const afterBoundary = step.end?.outcome === 'ok' && step.boundary === 'done';
      if (!blocked && !step.stopping && !step.manualCovered && (step.end?.outcome === 'error' || afterBoundary)
          && (step.stage === 'ordinary' || step.stage === 'idle')) {
        const manual = this.takeManual();
        if (manual != null) return this.check('manual', manual);
      }
      if (this.manualId) {
        if (this.progress?.phase !== 'waiting') this.show('manual', 'waiting');
        if (this.io.held.any(this.manualId)) this.release(blocked ? 'restart' : 'send', this.manualId);
        return;
      }
    }
    if (this.io.held.any()) {
      this.release(blocked ? 'restart' : 'send');
    } else if (resume && !blocked && !state.pending && !state.busy) {
      try {
        void this.io.send(systemMessage(AUTO_CONTINUE_TEXT, 'continue')).catch(e => this.report(e));
      } catch (e) {
        this.report(e);
      }
    }
  }

  private release(to: 'send' | 'restart', exceptId?: string) {
    try {
      if (exceptId) this.io.held.release(to, exceptId);
      else this.io.held.release(to);
    } catch (error) {
      this.report(error);
      if (to === 'send' && this.io.held.any()) this.release('restart', exceptId);
    }
  }

  cancel(reason: Block | 'exit' | 'interrupt' = 'interrupt') {
    const step = this.current;
    const block = this.io.state().blocked ?? (reason === 'interrupt' ? undefined : reason);
    if (block) this.due = false;
    if (step) {
      const message = block === 'shutdown' ? '服务正在关闭' : block === 'restart' ? '等待服务重启'
        : block === 'exit' ? '引擎进程已退出' : '压缩已中断';
      if (!block && !step.end && step.stage !== 'card' && step.stage !== 'handoff') return this.stop(step, message);
      this.finish(step, message, false, block);
    } else if (this.manualId && block) {
      if (block !== 'quota') this.release('restart');
    }
    if (block) {
      this.manualId = undefined;
      if (this.progress?.phase === 'waiting') this.publish();
    }
  }

  close(reason: 'switch' | 'shutdown' = 'shutdown') {
    if (this.closed) return;
    this.closed = true;
    try {
      this.cancel(reason);
    } finally {
      owners.get(this.io.decisions)?.delete(this.id);
    }
  }
}
