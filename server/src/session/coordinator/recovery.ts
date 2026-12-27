import type { SessionConfig } from '@cosyee/shared';
import type { DualApplication } from '../../engine/host/application.js';
import type { V2MainEngine } from '../../engine/host/mainEngine.js';
import type { DotState, InflightPhase } from '../../state.js';
import type { Sessions } from '../../sessions.js';
import type { StopStore } from '../../stops.js';
import type { StateStore } from '../../workspaces.js';
import type { SessionStore } from '../store.js';
import type { StartupRoute } from '../mailbox.js';
import type { DrainPorts, Drains, SessionDrainOutcome } from './drain.js';

export interface RecoveryPorts {
  dual: DualApplication;
  dots: DotState;
  sessions: Sessions;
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
  unavailable(id: string): boolean;
  error(id: string, message: string): void;
  queue(id: string): void;
  extras(id: string): string[];
  fallback(id: string): SessionConfig;
  send(id: string, cwd: string, text: string, config: SessionConfig): Promise<unknown>;
  acquire(id: string, cwd: string, config: SessionConfig): V2MainEngine;
  dropWriter(id: string, writer: string): void;
  operations(): void;
  quota(): void;
  poll(): void;
  protectedGhost(id: string): boolean;
  accountDir(id: string): string | null;
  forgetGhost(id: string): void;
  sidebar(): void;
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
  const lead = reason === 'account' ? '执行账号已切换，从中断处继续。' : '服务已重启，从中断处继续。';
  const base = phase === 'tool-running'
    ? `${lead}上次的工具调用在执行中被中断，结果可能不完整，先核实再继续。`
    : lead;
  const parts = (extras ?? []).map(s => s.trim()).filter(Boolean);
  return parts.length > 0 ? `${base}\n\n${parts.join('\n\n')}` : base;
}

export class Recovery {
  protected closed = false;
  protected readonly startupRoutes = new Map<string, StartupRoute>();
  protected readonly pendingResume = new Map<string, NodeJS.Timeout>();
  private readonly running = new Map<string, object>();
  // 只在有授权的会话跟踪停止操作；清空再同值写回也必须废掉旧授权。
  private readonly revisions = new Map<string, object>();
  recoveryStarted = false;
  readonly externalRecovery = new Set<string>();
  readonly answeredPrompts = new Map<string, string>();

  constructor(protected readonly p: RecoveryPorts, protected readonly drains: Drains, protected readonly host: DrainPorts) {}

  hasPendingResume(id: string) { return this.pendingResume.has(id); }
  busy(id: string) { return this.hasPendingResume(id) || this.running.has(id); }

  stopChanged(id: string) {
    if (this.revisions.has(id)) this.revisions.set(id, {});
  }

  protected identity(id: string, legacy = false) {
    const { store } = this.p.dual.local;
    const { sessionStore, stops } = this.p;
    const row = legacy ? undefined : store.get(id);
    const epoch = row && store.bindingEpoch(id);
    const owner = this.p.runners.get(id);
    const stop = stops?.get(id);
    const binding = sessionStore.binding(id);
    const model = sessionStore.configOf(id)?.model;
    const revision = this.revisions.get(id) ?? {};
    this.revisions.set(id, revision);
    return (expected = owner) => {
      if (this.closed || this.p.runners.get(id) !== expected || this.p.purging(id) || this.p.store?.state.deleted[id] || this.revisions.get(id) !== revision ||
          (stop ? !stops?.isCurrent(id, stop) : stops?.get(id))) return false;
      const live = store.get(id);
      const bound = sessionStore.binding(id);
      return binding.engine === bound.engine && binding.accountId === bound.accountId && model === sessionStore.configOf(id)?.model &&
        (!row ? !live : !!live && live.kind === row.kind && live.ephemeral === row.ephemeral && live.createdAt === row.createdAt && live.model === row.model && live.cwd === row.cwd &&
          live.account.machine === row.account.machine && live.account.type === row.account.type && live.account.accountId === row.account.accountId &&
          epoch === store.bindingEpoch(id)) && !live?.requests?.length && !this.p.prompt(id);
    };
  }

  protected retire(id: string) { if (!this.busy(id) && !this.p.retrying.has(id)) this.revisions.delete(id); }

  cancel(id: string) {
    clearTimeout(this.pendingResume.get(id));
    const pending = this.pendingResume.delete(id);
    const running = this.running.delete(id);
    this.revisions.delete(id);
    return pending || running;
  }

  forget(id: string) {
    this.cancel(id);
    this.externalRecovery.delete(id);
    this.answeredPrompts.delete(id);
    this.startupRoutes.delete(id);
  }

  dispose() {
    this.closed = true;
    for (const timer of this.pendingResume.values()) clearTimeout(timer);
    this.pendingResume.clear();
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
    if (this.closed || !this.recoveryStarted || this.busy(id) || this.p.store?.state.deleted[id] || this.p.purging(id)) return;
    const flow = this.host.flow(id);
    if (flow.handoff || flow.quota || this.p.switching(id) || flow.compact || this.drains.isDraining(id) || this.drains.isHolding(id)) return;
    const { mailbox, store } = this.p.dual.local;
    const answered = this.answeredPrompts.get(id);
    if (mailbox.isIsolated(id) || mailbox.hasBlockedDelivery(id) || (!this.externalRecovery.has(id) && this.p.stops?.get(id)) ||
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
      const written = stops.writeSnapshot(id, { kind: 'interrupted', attempts: 0, state: 'stopped', at: this.p.now(),
        reason: reason === 'restart' ? '服务重启，这一轮没有执行完' : '切换执行账号后没能自动继续' });
      if (!stops.isCurrent(id, written) || this.closed) return;
    }
    dots.markUnread(id);
  }

  async resumeSession(id: string, phase: ResumePhase, reason: ResumeReason, opts?: { cwd?: string }) {
    if (this.closed || this.p.purging(id) || this.running.has(id) || phase === 'waiting-user') return;
    const token = {};
    this.running.set(id, token);
    const current = () => !this.closed && this.running.get(id) === token;
    const done = this.p.track(id);
    let accepted = false;
    try {
      accepted = await this.resumeBoundSession(id, phase, reason, current, opts?.cwd);
    } finally {
      if (current()) {
        this.running.delete(id);
        this.retire(id);
        if (accepted) {
          this.releaseRecovery(id);
          if (phase === 'deliver-only' && !this.drains.isHolding(id) && !this.drains.isDraining(id)) this.host.flush(id);
        }
      }
      done();
    }
  }

  private async resumeBoundSession(id: string, phase: ResumePhase, reason: ResumeReason, current: () => boolean, hint?: string) {
    const p = this.p;
    const local = p.dual.local;
    const { store, mailbox } = local;
    const existing = p.runners.get(id);
    const eligible = () => {
      const flow = this.host.flow(id);
      const runner = p.runners.get(id);
      return current() && !p.purging(id) && !p.store?.state.deleted[id] && !flow.handoff && !flow.quota &&
        !this.drains.isDraining(id) && !this.drains.isHolding(id) && (!runner || runner.status === 'idle' || flow.compact);
    };
    if (!eligible() || p.unavailable(id)) return false;
    if (mailbox.hasBlockedDelivery(id)) {
      if (p.retrying.has(id) || !this.isDeliveryIdle(id)) return false;
      p.retrying.add(id);
      try {
        if (!await this.settleDelivery(id, undefined, current) || !eligible()) return false;
      } finally { p.retrying.delete(id); }
      phase = store.inflightTurnId(id) ? 'generating' : 'deliver-only';
    }
    if (phase === 'deliver-only') return true;
    const turnId = store.inflightTurnId(id);
    const same = this.identity(id);
    let owner = p.runners.get(id);
    const valid = () => current() && same(owner) && turnId === store.inflightTurnId(id) && !mailbox.hasBlockedDelivery(id);
    let cwd = hint ?? p.cwdOf.get(id) ?? existing?.cwd;
    if (!cwd && p.sessions?.findCwd) {
      try { cwd = (await p.sessions.findCwd(id)) ?? undefined; } catch { /* 按缺目录回退 */ }
      if (!eligible() || !valid()) return false;
    }
    if (cwd) p.cwdOf.set(id, cwd);
    const config = p.sessionStore.configOf(id);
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
          text += `\n\n上一轮的用户消息没有写入历史，原文如下：\n${original}`;
        }
        if (!eligible() || !valid()) return false;
        const runner = owner = p.acquire(id, cwd, config);
        const separate = reason === 'account' || mailbox.holdReasons(id).some(r => r === 'imported' || r === 'compact' || r === 'restart');
        await runner.resumeInterrupted(turnId, text, () => valid() && this.canRecover(id, runner), separate);
        return current() && same(runner) && this.canRecover(id, runner);
      }
      if (!valid()) return false;
      await p.send(id, cwd, text, config);
      return true;
    } catch {
      if (valid()) this.fallbackInterrupted(id, reason);
      return false;
    }
  }

  private canRecover(id: string, runner: V2MainEngine) {
    const flow = this.host.flow(id);
    return this.p.runners.get(id) === runner && !this.closed && !this.drains.isHolding(id) &&
      !this.drains.isDraining(id) && !flow.quota && !flow.handoff && !this.p.stops?.get(id)?.error;
  }

  private isDeliveryIdle(id: string) {
    const runner = this.p.runners.get(id);
    const flow = this.host.flow(id);
    return !flow.handoff && !this.p.switching(id) && !flow.quota && !this.drains.isHolding(id) &&
      !this.drains.isDraining(id) && (!runner || runner.status === 'idle');
  }

  private async settleDelivery(id: string, choice?: 'resend' | 'discard', current = () => !this.closed): Promise<boolean> {
    const p = this.p;
    const local = p.dual.local;
    const { store, mailbox } = local;
    for (;;) {
      const blocked = store.receipts.blocked(id);
      const first = blocked[0];
      if (!first) break;
      const { messageId } = first.item;
      if (mailbox.isDelivering(first.attempt)) return false;
      const same = this.identity(id);
      const found = choice === 'discard' ? 'unknown' : await local.evidence(id,
        blocked.filter(row => row.attempt === first.attempt).map(row => row.item.messageId));
      const action = found === 'present' ? 'confirm' : found === 'absent' ? 'resend' : choice;
      choice = undefined;
      if (!current() || !same() || !this.isDeliveryIdle(id) || store.receipts.blocked(id)[0]?.attempt !== first.attempt) return false;
      const cwd = p.cwdOf.get(id) ?? store.get(id)?.cwd;
      if (!cwd) return false;
      p.cwdOf.set(id, cwd);
      if (!action) { p.undelivered(id); return false; }
      const runner = p.acquire(id, cwd, p.sessionStore.configOf(id) ?? p.fallback(id));
      if (!this.canRecover(id, runner)) return false;
      const settled = await runner.settleUnknown(messageId, action);
      if (!current() || !same(runner)) return false;
      if (!settled) { p.undelivered(id); return false; }
    }
    if (p.stops?.get(id)?.undelivered) p.stops.clear(id);
    p.queue(id);
    return true;
  }

  async resolveDelivery(id: string, messageId: string, action: 'resend' | 'discard') {
    const p = this.p;
    p.checkNotPurging(id);
    const { store } = p.dual.local;
    if (store.receipts.blocked(id)[0]?.item.messageId !== messageId) throw new Error('这条消息已处理，请刷新后查看');
    if (p.retrying.has(id) || !this.isDeliveryIdle(id)) throw new Error('会话正忙，请稍后再试');
    p.retrying.add(id);
    try {
      if (!(await this.settleDelivery(id, action))) {
        if (store.receipts.blocked(id)[0]?.item.messageId === messageId) throw new Error('会话正忙，请稍后再试');
        return;
      }
      await this.resumeSession(id, store.inflightTurnId(id) ? 'generating' : 'deliver-only', 'restart');
    } finally { p.retrying.delete(id); this.retire(id); }
  }
}
