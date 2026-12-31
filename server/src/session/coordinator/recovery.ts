import type { SessionConfig } from '@cosyee/shared';
import { constants } from 'node:os';
import { DamagedRecord } from '../../engine/shared/persisted.js';
import { accountKey } from '../../engine/runtime/common.js';
import type { MainBinding } from '../../engine/host/localTypes.js';
import type { DualApplication } from '../../engine/host/application.js';
import type { V2MainEngine } from '../../engine/host/mainEngine.js';
import { eventText } from '../../promptEngineering/catalog.js';
import type { DotState, InflightPhase } from '../../state.js';
import type { Sessions } from '../index.js';
import type { StopStore } from '../../stops.js';
import { sessionEntry } from '../../engine/shared/pathIds.js';
import type { StateStore } from '../../workspaces.js';
import type { SessionStore } from '../store.js';
import type { StartupRoute } from '../mailbox.js';
import type { DrainPorts, Drains, SessionDrainOutcome } from './drain.js';
import { interruptedEvidence } from './legacyRecovery.js';

export interface RecoveryPorts {
  hasRetiredPrompt?(id: string): boolean;
  dual: DualApplication;
  dots: DotState;
  sessions: Pick<Sessions, 'findCwd' | 'locateSync'>;
  store?: StateStore;
  stops?: StopStore;
  sessionStore: SessionStore;
  cwdOf: Map<string, string>;
  runners: ReadonlyMap<string, V2MainEngine>;
  retrying: Set<string>;
  dirExists(cwd: string): boolean;
  now(): number;
  track(id: string): () => void;
  purging(id: string): boolean;
  checkNotPurging(id: string): void;
  switching(id: string): boolean;
  prompt(id: string, answered?: string): boolean;
  matches(id: string, target: MainBinding): boolean;
  unavailable(id: string): boolean;
  directoryReady?(id: string): Promise<void> | undefined;
  error(id: string, message: string): void;
  queue(id: string): void;
  extras(id: string): string[];
  fallback(id: string): SessionConfig;
  resolveConfig?(id: string, cwd: string): Promise<SessionConfig>;
  send(id: string, cwd: string, text: string, config: SessionConfig): Promise<unknown>;
  /** 同步申请单一恢复者。接手方须独立重新核验身份、占用、旧轮和回执；true 仅表示接管，不代表投递。 */
  admitCompactWork?(id: string, recordId: string, cwd: string, config: SessionConfig): boolean;
  acquire(id: string, cwd: string, config: SessionConfig): V2MainEngine;
  dropWriter(id: string, writer: string): void;
  operations(): void;
  quota(): void;
  poll(): void;
  protectedGhost(id: string): boolean;
  accountDir(id: string): string | null;
  forgetGhost(id: string, cwd?: string): void;
  undelivered(id: string): void;
}

type ResumeReason = 'account' | 'restart';
export type ResumePhase = InflightPhase | 'deliver-only';

export function resumePhaseOf(outcome: SessionDrainOutcome, runnerPhase?: InflightPhase | null): ResumePhase {
  switch (outcome) {
    case 'idle':
    case 'text-done': return 'deliver-only';
    case 'waiting-user': return 'waiting-user';
    case 'tool-boundary': return 'tool-boundary';
    case 'forced': return runnerPhase === 'tool-running' ? 'tool-running' : 'generating';
  }
}

export function resumePromptText(phase: InflightPhase, extras?: readonly string[], reason: ResumeReason = 'restart'): string {
  const lead = eventText(reason === 'account' ? 'recovery/account' : 'recovery/restart', 'resume', 'main');
  const base = phase === 'tool-running' ? lead + eventText('recovery/tool-running', 'resume', 'main') : lead;
  const parts = (extras ?? []).map(s => s.trim()).filter(Boolean);
  return parts.length > 0 ? `${base}\n\n${parts.join('\n\n')}` : base;
}

interface DeliveryCheck {
  current(): boolean;
  timer?: NodeJS.Timeout;
  waiting?: boolean;
  attempt?: string;
  settling?: boolean;
  stopped?: boolean;
  resume?: ResumeReason;
}

export class Recovery {
  protected closed = false;
  get disposed() { return this.closed; }
  protected readonly startupRoutes = new Map<string, StartupRoute>();
  protected readonly pendingResume = new Map<string, NodeJS.Timeout>();
  private readonly running = new Map<string, object>();
  private readonly checks = new Map<string, DeliveryCheck>();
  // 连续失联最多立即补投一次。只记每个会话最近的业务号，不保留正文。
  private readonly retriedNotice = new Map<string, string>();
  // 只在有授权的会话跟踪停止操作；清空再同值写回也必须废掉旧授权。
  private readonly revisions = new Map<string, object>();
  recoveryStarted = false;
  readonly externalRecovery = new Set<string>();
  readonly answeredPrompts = new Map<string, string>();

  constructor(protected readonly p: RecoveryPorts, protected readonly drains: Drains, protected readonly host: DrainPorts) {}

  private readonly evidence = new Map<string, { turn?: string; epoch: string; unsafe: () => boolean }>();
  private readonly retired = new Set<string>();

  protected async inspectInterrupted(id: string) {
    const p = this.p, { store } = p.dual.local;
    const turn = store.inflightTurnId(id), row = store.get(id);
    if (p.dots.isLiveInflight?.(id) || (row && (row.kind !== 'chat' || row.ephemeral || row.account.machine !== 'local')) ||
        (turn && p.runners.get(id)?.turnId === turn)) return;
    const epoch = store.bindingEpoch(id);
    if (!this.retireInterrupted(id, turn)) {
      const unsafe = await interruptedEvidence(p, id, turn);
      if (this.closed || turn !== store.inflightTurnId(id) || epoch !== store.bindingEpoch(id) || p.dots.isLiveInflight?.(id)) return;
      if (unsafe) this.evidence.set(id, { turn, epoch, unsafe });
      this.retireInterrupted(id, turn);
    }
  }

  // 只撤销旧轮的自动续接资格；不拒绝新消息，也不代答其他请求或消费未决回执。
  retireInterrupted(id: string, turn?: string) {
    const p = this.p, { store } = p.dual.local;
    const proof = this.evidence.get(id);
    if (proof && (proof.turn !== turn || proof.epoch !== store.bindingEpoch(id))) return true;
    if (!this.retired.has(id) && !store.hasRetiredRequest(id) && !store.legacyDecision(id) && !p.hasRetiredPrompt?.(id) && !proof?.unsafe()) return false;
    if (turn !== store.inflightTurnId(id) || p.dots.isLiveInflight?.(id)) return true;
    const waiting = store.get(id)?.requests?.length || p.prompt(id);
    if (!waiting) {
      if (turn) store.finishInflight(id, turn);
      if (p.dots.getInflight?.(id)?.phase === 'waiting-user') p.dots.clearInflight(id);
    }
    if (this.retired.has(id)) return true;
    this.retired.add(id);
    this.evidence.delete(id);
    p.dots.markUnread(id);
    return true;
  }

  hasPendingResume(id: string) { return this.pendingResume.has(id) || !!this.checks.get(id)?.timer; }
  protected guarded<T>(id: string, run: () => T): T | undefined {
    if (this.p.dual.local.mailbox.blocksOrdinary(id)) return;
    try { return run(); }
    catch (error) { this.isolate(id, error); }
  }

  isolate(id: string, error: unknown, otherwise?: () => void) {
    const failure = error as (NodeJS.ErrnoException & { errcode?: number }) | null;
    const code = failure?.code;
    // 多绑参数也是 ERR_SQLITE_ERROR，但 SQLITE_RANGE (25) 不是库故障。
    if (typeof code === 'string' && (Object.hasOwn(constants.errno, code) || (code.startsWith('ERR_SQLITE_') && failure?.errcode !== 25))) throw error;
    if (otherwise && !(error instanceof SyntaxError || error instanceof DamagedRecord)) return otherwise();
    const { mailbox } = this.p.dual.local;
    this.drains.pendingFlows.delete(id);
    if (mailbox.isIsolated(id)) return;
    mailbox.isolate(id);
    if (!this.p.store?.state.unread?.[id]) this.p.dots.markUnread(id);
  }

  // 已交给后台的任务不能再拒绝启动，保留意图供下次接管。
  backgroundFailure(id: string, error: unknown) {
    try { this.isolate(id, error, () => this.p.dots.markUnread(id)); }
    catch (cause) {
      console.warn('[engine-v2] 后台恢复失败，待下次启动重试', id, cause);
      this.p.dots.markUnread(id);
    }
  }

  busy(id: string) { return this.pendingResume.has(id) || this.running.has(id) || this.checks.has(id); }

  stopChanged(id: string) {
    if (this.revisions.has(id)) this.revisions.set(id, {});
  }

  protected identity(id: string, legacy = false, delivery?: DeliveryCheck) {
    const { store } = this.p.dual.local;
    const { sessionStore, stops } = this.p;
    const row = legacy ? undefined : store.get(id);
    const epoch = row && store.bindingEpoch(id);
    const owner = this.p.runners.get(id);
    const stop = stops?.get(id);
    const binding = sessionStore.binding(id);
    const sameBinding = delivery?.current ?? (() => {
      const bound = sessionStore.binding(id);
      return binding.engine === bound.engine && binding.accountId === bound.accountId;
    });
    const model = sessionStore.configOf(id)?.model;
    const revision = this.revisions.get(id) ?? {};
    this.revisions.set(id, revision);
    return (expected = owner) => {
      if (this.closed || this.p.runners.get(id) !== expected || this.p.purging(id) || sessionEntry(this.p.store?.state.deleted, id) || this.revisions.get(id) !== revision ||
          (stop ? !stops?.isCurrent(id, stop) : stops?.get(id))) return false;
      const live = store.get(id);
      return sameBinding() && model === sessionStore.configOf(id)?.model &&
        (!row ? !live : !!live && live.kind === row.kind && live.ephemeral === row.ephemeral && live.createdAt === row.createdAt && live.model === row.model && live.cwd === row.cwd &&
          live.account.machine === row.account.machine && live.account.type === row.account.type && live.account.accountId === row.account.accountId &&
          epoch === store.bindingEpoch(id)) && !live?.requests?.length && !this.p.prompt(id);
    };
  }

  protected retire(id: string) { if (!this.busy(id) && !this.p.retrying.has(id)) this.revisions.delete(id); }

  cancelResume(id: string) {
    // 手动新发已受理，不能让旧轮的冷恢复限制继续扣住新消息。
    this.retired.delete(id);
    this.evidence.delete(id);
    const check = this.checks.get(id);
    if (check) {
      check.resume = undefined;
      return true;
    }
    clearTimeout(this.pendingResume.get(id));
    const pending = this.pendingResume.delete(id);
    const running = this.running.delete(id);
    this.revisions.delete(id);
    return pending || running;
  }

  cancel(id: string) {
    const cancelled = this.cancelResume(id);
    const check = this.checks.get(id);
    if (check) {
      check.stopped = true;
      // 正在写结清结果时仍由 runCheck 收尾，提前移除会没人放行队尾。
      if (!check.settling && this.finishCheck(id, check)) void this.resumeReady(id, 'deliver-only', 'restart');
    }
    return cancelled;
  }

  forget(id: string) {
    clearTimeout(this.checks.get(id)?.timer);
    this.checks.delete(id);
    this.cancelResume(id);
    this.externalRecovery.delete(id);
    this.answeredPrompts.delete(id);
    this.startupRoutes.delete(id);
    this.retriedNotice.delete(id);
  }

  dispose() {
    this.evidence.clear();
    this.retired.clear();
    this.closed = true;
    for (const timer of this.pendingResume.values()) clearTimeout(timer);
    this.pendingResume.clear();
    for (const check of this.checks.values()) clearTimeout(check.timer);
    this.checks.clear();
    this.retriedNotice.clear();
    this.running.clear();
    this.revisions.clear();
    this.externalRecovery.clear();
    this.answeredPrompts.clear();
    this.startupRoutes.clear();
  }

  resumeExternal(id: string) {
    if (!this.recoveryStarted || this.p.stops?.get(id) || this.startupRoutes.get(id) === 'recovery') this.externalRecovery.add(id);
    this.releaseRecovery(id);
  }

  releaseRecovery(id: string, route: 'recovery' | 'staggered' = 'recovery', permit?: () => boolean) {
    if (this.closed || !this.recoveryStarted || sessionEntry(this.p.store?.state.deleted, id) || this.p.purging(id)) return;
    const check = this.checks.get(id);
    if (check?.waiting && this.isDeliveryIdle(id)) {
      clearTimeout(check.timer);
      check.timer = undefined;
      void this.runCheck(id, check);
      return;
    }
    if (this.busy(id) || this.p.dual.local.mailbox.isIsolated(id) || this.retired.has(id)) return;
    const flow = this.host.flow(id);
    if (flow.handoff || flow.quota || this.p.switching(id) || flow.compact || this.drains.isDraining(id) || this.drains.isHolding(id)) return;
    const { mailbox, store } = this.p.dual.local;
    const answered = this.answeredPrompts.get(id);
    if (mailbox.blocksOrdinary(id) || mailbox.hasBlockedDelivery(id) || (!this.externalRecovery.has(id) && this.p.stops?.get(id)) ||
        store.get(id)?.requests?.some(r => r.requestId !== answered) || this.p.prompt(id, answered)) return;
    this.externalRecovery.delete(id);
    this.answeredPrompts.delete(id);
    if (permit) permit();
    else mailbox.allowSession(id, route);
  }

  protected fallbackInterrupted(id: string, reason: ResumeReason) {
    const { stops, dots } = this.p;
    if (this.closed) return;
    if (stops && !stops.get(id)) {
      const written = stops.replaceIfCurrent(id, null, { kind: 'interrupted', attempts: 0, state: 'stopped', at: this.p.now(),
        reason: reason === 'restart' ? '服务重启，这一轮没有执行完' : '切换执行账号后没能自动继续' });
      if (!written || this.closed) return;
    }
    dots.markUnread(id);
  }

  async resumeSession(id: string, phase: ResumePhase, reason: ResumeReason, opts?: { cwd?: string }) {
    if (this.closed || this.p.dual.local.mailbox.blocksOrdinary(id) || this.p.purging(id) || this.running.has(id) || this.checks.has(id) || phase === 'waiting-user') return;
    if (this.p.dual.local.mailbox.hasBlockedDelivery(id)) return this.checkDelivery(id, reason);
    return this.resumeReady(id, phase, reason, opts?.cwd);
  }

  private async resumeReady(id: string, phase: Exclude<ResumePhase, 'waiting-user'>, reason: ResumeReason, cwd?: string) {
    const token = {};
    this.running.set(id, token);
    const current = () => !this.closed && this.running.get(id) === token;
    const done = this.p.track(id);
    let accepted = false;
    try {
      accepted = await this.resumeBoundSession(id, phase, reason, current, cwd);
    } finally {
      try {
        if (current()) {
          this.running.delete(id);
          this.retire(id);
          if (accepted) {
            this.releaseRecovery(id);
            if (phase === 'deliver-only' && !this.drains.isHolding(id) && !this.drains.isDraining(id)) this.host.flush(id);
          }
        }
      } finally { done(); }
    }
  }

  private async resumeBoundSession(id: string, phase: ResumePhase, reason: ResumeReason, current: () => boolean, hint?: string) {
    const p = this.p;
    const local = p.dual.local;
    const { store, mailbox } = local;
    const existing = p.runners.get(id);
    const turnId = store.inflightTurnId(id);
    if (phase !== 'deliver-only' && this.retireInterrupted(id, turnId)) return false;
    const eligible = () => {
      const flow = this.host.flow(id);
      const runner = p.runners.get(id);
      return current() && turnId === store.inflightTurnId(id) && !p.purging(id) && !sessionEntry(p.store?.state.deleted, id) && !flow.handoff && !flow.quota &&
        !this.drains.isDraining(id) && !this.drains.isHolding(id) && (!runner || runner.status === 'idle' || flow.compact);
    };
    const pending = p.directoryReady?.(id);
    if (pending) {
      const same = this.identity(id);
      await pending;
      if (!current() || !same(existing)) return false;
    }
    if (!eligible() || p.unavailable(id)) return false;
    if (phase === 'deliver-only') return true;
    const same = this.identity(id);
    let owner = p.runners.get(id);
    const valid = () => current() && same(owner) && turnId === store.inflightTurnId(id) && !mailbox.hasBlockedDelivery(id);
    let cwd = hint ?? p.cwdOf.get(id) ?? existing?.cwd;
    if (!valid()) return false;
    if (!cwd && p.sessions?.findCwd) {
      try { cwd = (await p.sessions.findCwd(id)) ?? undefined; } catch { /* 按缺目录回退 */ }
      if (!eligible() || !valid()) return false;
    }
    if (cwd) p.cwdOf.set(id, cwd);
    const config = p.sessionStore.configOf(id) ?? (cwd && await p.resolveConfig?.(id, cwd));
    if (!eligible() || !valid()) return false;
    if (!cwd || !p.dirExists(cwd) || !config) {
      if (valid()) this.fallbackInterrupted(id, reason);
      return false;
    }
    let text = resumePromptText(phase, p.extras(id), reason);
    try {
      if (turnId) {
        const input = store.turnInput(id, turnId);
        const original = input.map(item => item.text).filter(Boolean).join('\n\n');
        if (original && await local.evidence(id, input.map(item => item.id)) === 'absent') {
          text += `\n\n${eventText('recovery/missing-input', 'resume', 'main')}\n${original}`;
        }
        if (!eligible() || !valid() || this.retireInterrupted(id, turnId)) return false;
        const runner = owner = p.acquire(id, cwd, config);
        const separate = reason === 'account' || mailbox.holdReasons(id).some(r => r === 'imported' || r === 'compact' || r === 'restart');
        const accepted = await runner.resumeInterrupted(turnId, text, () => valid() && this.canRecover(id, runner), separate);
        return accepted && current() && same(runner) && this.canRecover(id, runner);
      }
      if (!valid() || this.retireInterrupted(id)) return false;
      await p.send(id, cwd, text, config);
      return current();
    } catch (error) {
      this.isolate(id, error, () => { if (valid()) this.fallbackInterrupted(id, reason); });
      return false;
    } finally { this.evidence.delete(id); }
  }

  private canRecover(id: string, runner: V2MainEngine) {
    const flow = this.host.flow(id);
    return this.p.runners.get(id) === runner && !this.closed && !this.drains.isHolding(id) &&
      !this.drains.isDraining(id) && !flow.quota && !flow.handoff && !this.p.stops?.get(id)?.error;
  }

  protected isDeliveryIdle(id: string) {
    const runner = this.p.runners.get(id);
    const flow = this.host.flow(id);
    return !flow.handoff && !this.p.switching(id) && !flow.quota && !flow.compact && !this.drains.isHolding(id) &&
      !this.drains.isDraining(id) && (!runner || runner.status === 'idle');
  }

  // 冷核对串行读取原生历史，不占用普通会话的启动队列。装配后接管前等这一批完成。
  private ownerChecks = Promise.resolve();
  ownerChecksDone() { return this.ownerChecks; }
  protected checkOwnerReceipt(id: string) {
    this.ownerChecks = this.ownerChecks.then(async () => {
      const p = this.p, local = p.dual.local;
      const { store, mailbox } = local;
      if (this.closed || !mailbox.ownerHeld(id) || this.busy(id)) return;
      const blocked = store.receipts.blocked(id);
      if (blocked.length !== 1) return;
      const [{ attempt, item }] = blocked;
      const { messageId } = item;
      const row = store.get(id), bound = p.sessionStore.binding(id);
      if (!row || row.kind !== 'chat' || row.ephemeral || row.account.machine !== 'local' || row.account.type !== 'claude' ||
          bound.engine !== 'claude' || !bound.accountId || bound.accountId !== row.account.accountId ||
          item.source !== 'system' || item.content.length !== 1 || item.content[0]?.type !== 'text') return;
      const binding = JSON.stringify([accountKey(row.account), row.cwd]);
      const same = this.identity(id);
      const valid = () => same() && mailbox.ownerHeld(id) && this.isDeliveryIdle(id) && !p.retrying.has(id) &&
        !p.runners.has(id) && !p.dual.hasOwner(id) && !store.hasAnyInflight(id) && !mailbox.isDelivering(attempt) &&
        store.receipts.systemHead(id, attempt) === undefined && store.receipts.turnOf(id, attempt)?.steer === false &&
        store.receipts.matchesBinding(id, attempt, binding);
      const done = p.track(id);
      try {
        if (!valid()) return;
        const found = await local.evidence(id, [messageId]);
        if (this.closed || (found !== 'present' && found !== 'absent') || !valid()) return;
        store.transaction(() => {
          const live = store.receipts.blocked(id);
          if (live.length !== 1 || live[0].attempt !== attempt || live[0].item.messageId !== messageId || !valid()) return;
          // absent 只退回原号，不生成替换消息；待管家验证原信后才可再投。
          const claim = { sessionId: id, attempt, kind: 'prompt' as const, ids: [messageId] };
          if (found === 'present') store.receipts.confirm(claim);
          else store.receipts.release(claim);
        });
      } finally { done(); this.retire(id); }
    }).catch(error => this.backgroundFailure(id, error));
  }

  // 只认持久原件。重试、交接等专用系统头可能携带用户整批，仍按原流程处置。
  noticeHead(id: string, blocked = this.p.dual.local.store.receipts.blocked(id)) {
    const first = blocked[0];
    if (!first || first.item.source !== 'system' || blocked.some(row => row.attempt === first.attempt && row.item.source !== 'system') ||
        this.p.dual.local.store.receipts.systemHead(id, first.attempt) !== undefined) return;
    return first;
  }

  observed(id: string, keys: readonly string[]) {
    const { lifecycle } = this.p.dual.local.store.receipts;
    return keys.every(key => {
      const state = lifecycle.state(id, key);
      return state === 'completed' || state === 'delivered';
    });
  }

  checkReceipt(id: string) {
    this.p.dual.local.mailbox.awaitSettlement(id);
    void this.checkDelivery(id, 'restart');
  }

  // 核对归回执所有，续跑只是结清后的可取消动作。错峰和等待占用结束共用同一份授权。
  protected checkDelivery(id: string, reason: ResumeReason, delay = 0, choice?: 'resend' | 'discard'): Promise<void> | void {
    if (this.closed || this.checks.has(id) || this.p.dual.local.mailbox.blocksOrdinary(id)) return;
    const p = this.p;
    const { store } = p.dual.local;
    const binding = p.sessionStore.binding(id);
    const epoch = store.bindingEpoch(id);
    // 断电时业务绑定可能尚未落盘；新受理补齐原账号不算换绑。
    const account = binding.accountId ?? store.get(id)?.account.accountId;
    const check: DeliveryCheck = {
      resume: reason,
      current: () => {
        if (this.closed || this.checks.get(id) !== check || p.purging(id) || sessionEntry(p.store?.state.deleted, id)) return false;
        const live = p.sessionStore.binding(id);
        return live.engine === binding.engine && (live.accountId === binding.accountId || live.accountId === account) && store.bindingEpoch(id) === epoch;
      },
    };
    this.checks.set(id, check);
    if (delay) this.scheduleCheck(id, check, delay);
    else return this.runCheck(id, check, choice);
  }

  private scheduleCheck(id: string, check: DeliveryCheck, delay: number) {
    check.timer = setTimeout(() => {
      check.timer = undefined;
      void this.runCheck(id, check);
    }, delay);
    check.timer.unref?.();
  }

  private async runCheck(id: string, check: DeliveryCheck, choice?: 'resend' | 'discard') {
    const p = this.p;
    check.waiting = false;
    let settled = false;
    try {
      if (!this.occupied(id, check) && check.current()) {
        const done = p.track(id);
        p.retrying.add(id);
        try {
          if (!p.unavailable(id)) settled = await this.settleDelivery(id, check, choice);
        } finally { p.retrying.delete(id); done(); }
      }
    } catch (error) {
      this.backgroundFailure(id, error);
      if (!p.dual.local.mailbox.isIsolated(id) && this.checks.get(id) === check) p.error(id, error instanceof Error ? error.message : '恢复会话失败');
    }
    if (p.dual.local.mailbox.isIsolated(id)) {
      if (this.checks.get(id) === check) this.checks.delete(id);
      this.retire(id);
      return;
    }
    try {
      if (!this.finishCheck(id, check)) return;
      // 结清后授权才失效（新消息、停止、换绑）也要放行队尾；中途新出现的停止记录只挡续跑。
      const resume = check.resume && (settled || !p.stops?.get(id)) && p.dual.local.store.inflightTurnId(id);
      const phase = resume ? 'generating' : 'deliver-only';
      await this.resumeReady(id, phase, check.resume ?? 'restart');
    } catch (error) { this.backgroundFailure(id, error); }
  }

  private occupied(id: string, check: DeliveryCheck) {
    return this.p.retrying.has(id) || !this.isDeliveryIdle(id) ||
      (!!check.attempt && this.p.dual.local.mailbox.isDelivering(check.attempt));
  }

  // 排空解除由 releaseRecovery 唤醒；其余占用没有统一结束通知，定时只看占用。
  private finishCheck(id: string, check: DeliveryCheck): boolean {
    if (this.checks.get(id) !== check) {
      this.retire(id);
      return false;
    }
    clearTimeout(check.timer);
    const p = this.p;
    let live: boolean, blocked: boolean;
    check.waiting = false;
    try {
      live = !this.closed && !p.purging(id) && !sessionEntry(p.store?.state.deleted, id);
      blocked = p.dual.local.mailbox.hasBlockedDelivery(id);
      // 停止后仍有未决就立即交给用户；已经结清的继续等占用结束再放行。
      if (live && (!check.stopped || !blocked || this.host.flow(id).quota) && this.occupied(id, check)) {
        this.scheduleCheck(id, check, 1000);
        check.waiting = true;
        return false;
      }
    } finally {
      if (!check.waiting) {
        this.checks.delete(id);
        this.retire(id);
      }
    }
    if (!live) return false;
    // 先撤销旧授权。只按当前队首登记选择入口，不用旧查询结果，也不查新账号历史。
    const undelivered = p.stops?.get(id)?.undelivered;
    if (blocked) {
      const group = p.dual.local.store.receipts.blocked(id);
      if (this.noticeHead(id, group) || this.observed(id, group.filter(row => row.attempt === group[0].attempt).map(row => row.item.messageId))) return false;
      if (!undelivered || undelivered !== group[0]?.item.messageId) p.undelivered(id);
      return false;
    }
    if (undelivered) p.stops?.clear(id);
    p.queue(id);
    // confirm 补建后已换成回合证据。两个调用方都立即进入 resumeReady，在那里异步核实新代再兑现许可。
    return true;
  }

  private async settleDelivery(id: string, check: DeliveryCheck, choice?: 'resend' | 'discard'): Promise<boolean> {
    const p = this.p;
    const local = p.dual.local;
    const { store, mailbox } = local;
    for (;;) {
      const blocked = store.receipts.blocked(id);
      const first = blocked[0];
      if (!first) break;
      if (check.stopped) return false;
      const { messageId } = first.item;
      const notice = this.noticeHead(id, blocked);
      if (notice && choice) return false;
      check.attempt = first.attempt;
      if (mailbox.isDelivering(first.attempt)) return false;
      const row = store.get(id);
      const bound = p.sessionStore.binding(id);
      const original = row && (!bound.accountId || bound.accountId === row.account.accountId) &&
        store.receipts.matchesBinding(id, first.attempt, JSON.stringify([accountKey(row.account), row.cwd]));
      const same = this.identity(id, false, check);
      const ids = blocked.filter(row => row.attempt === first.attempt).map(row => row.item.messageId);
      // EOF、模型输出均强于原生输入缺失；历史查询期间也可能刚好读完。
      let observed = this.observed(id, ids);
      let found: 'present' | 'absent' | 'unknown' = 'unknown';
      if (!observed && original && choice !== 'discard' && !(notice && this.retriedNotice.get(id) === messageId)) {
        found = await local.evidence(id, ids);
        observed = this.observed(id, ids);
      }
      const automatic = !choice;
      const action = found === 'present' ? 'confirm' : found === 'absent' ? 'resend' : choice;
      choice = undefined;
      if (!same() || !this.isDeliveryIdle(id) || store.receipts.blocked(id)[0]?.attempt !== first.attempt) return false;
      if (observed || (notice && action !== 'confirm')) {
        // 已有输出的整组只补结清，不补造中断轮再插入原文。通知失联不改业务 pending。
        const retry = !observed && action === 'resend' && !this.retireInterrupted(id, store.inflightTurnId(id));
        const changed = store.transaction(() => {
          if (mailbox.isDelivering(first.attempt) || !same() || !this.isDeliveryIdle(id)) return false;
          const live = store.receipts.blocked(id);
          const head = observed ? live[0] : this.noticeHead(id, live);
          if (head?.attempt !== first.attempt || head.item.messageId !== messageId) return false;
          if (!retry || this.observed(id, ids)) return store.receipts.resolve(id, first.attempt, 'confirm') !== false;
          if (!row || !store.receipts.matchesBinding(id, first.attempt, JSON.stringify([accountKey(row.account), row.cwd]))) return false;
          const kind = store.receipts.turnOf(id, first.attempt)?.steer ? 'steer' : 'prompt';
          return store.receipts.release({ sessionId: id, attempt: first.attempt, kind, ids });
        });
        if (!changed) return false;
        if (retry) this.retriedNotice.set(id, messageId);
        else this.retriedNotice.delete(id);
        mailbox.publishSettlement(id, ids);
        continue;
      }
      const cwd = p.cwdOf.get(id) ?? store.get(id)?.cwd;
      if (!cwd) return false;
      if (!action) return false;
      p.cwdOf.set(id, cwd);
      const config = p.sessionStore.configOf(id) ?? await p.resolveConfig?.(id, cwd) ?? p.fallback(id);
      if (!same() || !this.isDeliveryIdle(id) || store.receipts.blocked(id)[0]?.attempt !== first.attempt) return false;
      if (this.observed(id, ids)) continue;
      if (automatic && action === 'resend' && this.retireInterrupted(id, store.inflightTurnId(id))) return false;
      const runner = p.acquire(id, cwd, config);
      if (!this.canRecover(id, runner)) return false;
      check.settling = true;
      const settled = await runner.settleUnknown(messageId, action).finally(() => { check.settling = false; });
      if (!settled || !same(runner)) return false;
      // 确认已送达可能补建中断轮；旧证据只随同一次确认转移，不重新授权。
      const proof = this.evidence.get(id);
      if (action === 'confirm' && proof && !proof.turn) proof.turn = store.inflightTurnId(id);
      if (action === 'confirm') this.retireInterrupted(id, store.inflightTurnId(id));
    }
    return true;
  }

  async resolveDelivery(id: string, messageId: string, action: 'resend' | 'discard') {
    const p = this.p;
    p.checkNotPurging(id);
    const { store } = p.dual.local;
    if (this.p.dual.local.mailbox.blocksOrdinary(id)) throw new Error('会话不可按普通投递处置');
    const blocked = store.receipts.blocked(id);
    if (blocked[0]?.item.messageId !== messageId || this.noticeHead(id, blocked)) throw new Error('这条消息已处理，请刷新后查看');
    if (this.checks.has(id) || p.retrying.has(id) || !this.isDeliveryIdle(id)) throw new Error('会话正忙，请稍后再试');
    await this.checkDelivery(id, 'restart', 0, action);
    if (!this.closed && store.receipts.blocked(id)[0]?.item.messageId === messageId) throw new Error('会话正忙，请稍后再试');
  }
}
