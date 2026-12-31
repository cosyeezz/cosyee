import type { CompactTarget, SessionConfig, StopInfo, StopKind } from '@cosyee/shared';
import type { RunnerStopInfo } from '../../claude/runnerTypes.js';
import type { V2MainEngine } from '../../engine/host/mainEngine.js';
import { eventText } from '../../promptEngineering/catalog.js';
import { scheduler } from '../../scheduler/index.js';
import { ConcurrencyRetryGate } from './concurrencyGate.js';
import type { DrainPorts, Drains } from './drain.js';
import { decide } from './occupancy.js';
import type { Recovery, RecoveryPorts } from './recovery.js';
import { due, dueRetry, idleForRetry, retryAttempt, scheduleStop } from './retryPolicy.js';

type Result = { ok: boolean; error?: string; busy?: boolean };
type Restored = { cancelled?: string };
export interface RetryPorts {
  interval?: number;
  epoch(): number;
  beforeRetry(): Promise<void>;
  delegate(id: string, foregroundOnly?: boolean): boolean;
  account(id: string): { id: string; dir?: string | null } | null | undefined;
  defaultAccount: string;
  suggest(account: string, id: string, update: (pick: StopInfo['suggest'] | null) => void): StopInfo['suggest'] | null | Promise<StopInfo['suggest'] | null>;
  check(id: string, runner: V2MainEngine): void;
  align(id: string, config: SessionConfig): SessionConfig;
  restored(id: string, runtime: Restored): boolean;
  release(id: string): void;
  handoff(id: string, stop: StopInfo): Promise<Result>;
  switch(id: string, stop: StopInfo): Promise<Result>;
  compact(id: string, stop: StopInfo, target: CompactTarget): Promise<Result>;
}

/** 根据错误类型构造重试消息文案 */
export function retryPromptText(kind: StopKind): string {
  switch (kind) {
    case 'concurrency':
      return eventText('recovery/retry-concurrency', 'resume', 'main');
    case 'rate_limit':
      return eventText('recovery/retry-rate-limit', 'resume', 'main');
    case 'transient':
      return eventText('recovery/retry-transient', 'resume', 'main');
    case 'fatal':
      return eventText('recovery/retry-fatal', 'resume', 'main');
    case 'interrupted':
      return eventText('recovery/retry-interrupted', 'resume', 'main');
  }
}

export class Retry {
  private readonly concurrencyGate = new ConcurrencyRetryGate();
  private registered = false;
  private closed = false;
  private polling?: Promise<void>;

  constructor(private readonly p: RecoveryPorts, private readonly actions: RetryPorts,
    private readonly drains: Drains, private readonly host: DrainPorts, private readonly recovery: Recovery) {}

  start() {
    const everyMs = this.actions.interval ?? 1_000;
    if (this.registered || this.closed || !this.p.stops || everyMs <= 0) return;
    scheduler.register({
      id: 'claude.retryPoll', owner: 'claude', title: '限流/额度到期自动重试',
      group: 'session', lane: 'memory', cost: 'low', schedule: { kind: 'interval', everyMs },
      run: () => this.poll(),
    });
    this.registered = true;
  }

  dispose() {
    this.closed = true;
    if (this.registered) scheduler.unregister('claude.retryPoll');
    this.registered = false;
  }

  // 轮到执行才登记，排队中的命令、别的实例和账号诊断不参与；投递中又有准备重叠时，写停归最早登记的一次。
  private readonly deliveries = new WeakMap<object, { held: StopInfo | null }[]>();

  delivery(id: string, held = this.p.stops?.get(id) ?? null) {
    let owners: { held: StopInfo | null }[] | undefined;
    const owner = {
      held,
      bind: (target: object) => {
        owners = this.deliveries.get(target) ?? [];
        owners.push(owner);
        this.deliveries.set(target, owners);
      },
      release: () => {
        const at = owners?.indexOf(owner) ?? -1;
        if (at >= 0) owners!.splice(at, 1);
      },
    };
    return owner;
  }

  stopped(id: string, ev: RunnerStopInfo, held?: StopInfo | null, runner?: V2MainEngine) {
    const { stops, runners, cwdOf } = this.p;
    if (!stops || this.closed) return;
    const owner = runner && this.deliveries.get(runner)?.[0];
    if (owner) {
      // 冷启动尚无回合；即便已有回合快照，也只能按本次投递持有的身份写停。
      held = owner.held;
      if (!stops.isCurrent(id, held)) {
        if (!stops.isCurrent(id, null)) return;
        held = null;
      }
      // 自动重投仍缺同一项配置时，信箱会去重；closed 也不能重复发布或抹掉原提示。
      const prior = held?.setup;
      if (ev.kind === 'fatal' && prior && ev.setup?.need === prior.need && ev.setup.type === prior.type
          && ev.setup.accountId === prior.accountId) return;
    } else if (held === undefined) held = stops.get(id);
    const cwd = runners.get(id)?.cwd ?? cwdOf.get(id) ?? held?.cwd;
    const account = ev.kind === 'rate_limit' ? runners.get(id)?.accountId ?? this.actions.account(id)?.id : undefined;
    let written: StopInfo | undefined, suggest: StopInfo['suggest'];
    const update = (pick: StopInfo['suggest'] | null) => {
      if (this.closed || !written || this.p.retrying.has(id) || !stops.isCurrent(id, written)) return;
      if (pick?.account === suggest?.account && pick?.remainPct === suggest?.remainPct) return;
      const next = stops.replaceIfCurrent(id, written, { ...written, suggest: pick ?? undefined });
      if (next && owner?.held === written) owner.held = next;
    };
    if (account) {
      try {
        const initial = this.actions.suggest(account, id, update);
        if (initial instanceof Promise) void initial.then(update).catch(() => {});
        else suggest = initial ?? undefined;
      } catch { /* 建议不可用不影响排期 */ }
    }
    written = stops.replaceIfCurrent(id, held, { ...scheduleStop(ev, held, this.p.now()),
      ...(cwd && { cwd }), ...(account && { account }), ...(suggest && { suggest }) });
    if (written && owner) owner.held = written;
    return written;
  }

  unavailable(id: string, reason: string, held: StopInfo | null) {
    if (this.closed) return;
    const { stops, dots } = this.p;
    if (stops && !stops.replaceIfCurrent(id, held, {
      kind: 'interrupted', reason, attempts: 0, state: 'stopped', at: this.p.now(),
    })) return;
    if (!this.closed) dots.markUnread(id);
  }

  undelivered(id: string, held = this.p.stops?.get(id), restored?: Restored) {
    const { dual, stops, dots, cwdOf, runners } = this.p;
    const blocked = dual.local.store.receipts.blocked(id);
    const messageId = blocked[0]?.item.messageId;
    if (!messageId || this.closed) return;
    if (this.recovery.noticeHead(id, blocked) ||
        this.recovery.observed(id, blocked.filter(row => row.attempt === blocked[0].attempt).map(row => row.item.messageId))) {
      this.recovery.checkReceipt(id);
      return;
    }
    if (this.host.flow(id).quota && (!restored || !this.actions.restored(id, restored))) return;
    const cwd = cwdOf.get(id) ?? runners.get(id)?.cwd;
    if (stops && !stops.replaceIfCurrent(id, held ?? null, {
      kind: 'fatal', reason: '上一条消息可能没有送达，请选择重新发送或放弃',
      attempts: 0, state: 'stopped', at: this.p.now(), ...(cwd && { cwd }), undelivered: messageId,
    })) return;
    if (!this.closed) dots.markUnread(id);
  }

  private facts(id: string, restored?: Restored, stop?: StopInfo) {
    const flow = this.host.flow(id);
    const r = this.p.runners.get(id);
    return {
      handingOff: flow.handoff, compacting: flow.compact || (restored ? !this.actions.restored(id, restored) : flow.quota),
      engine: r && (r.alive ? r.status : 'exited' as const),
      pending: this.recovery.hasPendingResume(id) || this.p.dual.opened?.mailbox.isIsolated(id) || (!!r && !restored && !flow.paused && r.queueItems().length > 0),
      prompt: this.p.prompt(id), delegate: this.actions.delegate(id, stop?.kind === 'concurrency'), background: this.p.dots?.hasBackground(id),
    };
  }

  idle(id: string, restored?: Restored, stop?: StopInfo) { return idleForRetry({ ...this.facts(id, restored, stop), stop }); }

  poll(): Promise<void> {
    return this.polling ??= this.pollDue().finally(() => { this.polling = undefined; });
  }

  private dueAction(id: string, info: StopInfo) {
    return dueRetry({
      ...this.facts(id, undefined, info), retrying: this.p.retrying.has(id), draining: this.drains.isDraining(id), holding: this.drains.isHolding(id),
      switching: this.p.switching(id), purging: this.p.purging(id), stop: info,
      expectedOperation: info, currentOperation: this.p.stops?.operation(id, info) ?? null,
    }, this.p.now());
  }

  canSwitch(id: string, stop: StopInfo) {
    if (this.closed || this.dueAction(id, stop) !== 'switch') return false;
    // 只复核临时占用（含进程替换）；人工未决仍交给正式准入拒绝。
    return decide(this.drains.occupants(id, false), 'switch-account', { run: true }).action !== 'reject';
  }

  private async pollDue() {
    const { stops } = this.p;
    const epoch = this.actions.epoch();
    const paused = () => this.closed || this.drains.draining || this.drains.holdingForRestart || epoch !== this.actions.epoch();
    if (!stops || paused()) return;
    const now = this.p.now();
    for (const { sessionId: id, info } of stops.matching(s => due(s, now))) {
      if (paused()) return;
      await this.actions.beforeRetry();
      if (paused()) return;
      const decision = this.dueAction(id, info);
      if (decision === 'skip' || this.p.unavailable(id) || !stops.isCurrent(id, info) || paused()) continue;
      if (decision === 'compact') {
        // 原生压缩可能耗时数分钟，不阻塞其它会话的到点动作。
        void this.reset(id, info, decision).catch(e => console.warn('[retry] 到点压缩失败', e));
      } else if (decision === 'handoff' || decision === 'switch') await this.reset(id, info, decision);
      else await this.execute(id, info, undefined, true);
    }
  }

  private async reset(id: string, expected: StopInfo, action: 'handoff' | 'switch' | 'compact') {
    const { stops, retrying } = this.p;
    if (!stops) return;
    // 先消费排期再校验交接请求，取消等待也不能令下次轮询重新发起。
    const held = action === 'handoff' ? this.cancel(id, expected) : expected;
    if (!held) return;
    if (action === 'handoff') retrying.add(id);
    let error: string | undefined;
    try {
      const result = action !== 'compact' ? await this.actions[action](id, expected)
        : expected.onResetCompact ? await this.actions.compact(id, expected, expected.onResetCompact)
          : { ok: false, error: '缺少压缩账号或模型' };
      if (result.busy) return;
      if (!result.ok) error = result.error ?? '执行失败';
      else if (action === 'switch' && !retrying.has(id)) error = '会话当前无法立即执行';
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      if (action === 'handoff') retrying.delete(id);
    }
    if (error === undefined || this.closed) return;
    const at = this.p.now();
    if (action === 'compact') stops.replaceIfCurrent(id, held, { ...held, error, at });
    else stops.replaceIfCurrent(id, held, {
      kind: held.kind, reason: `${action === 'handoff' ? '交接' : '切换账号'}失败：${error}`,
      ...(held.cwd && { cwd: held.cwd }), ...(held.account && { account: held.account }),
      ...(held.resetsAt !== undefined && { resetsAt: held.resetsAt }), attempts: held.attempts, state: 'stopped', at,
    });
  }

  async now(id: string): Promise<Result> {
    if (!this.p.stops) return { ok: false, error: '未启用重试记录' };
    const info = this.p.stops.get(id);
    return info ? this.execute(id, info) : { ok: false, error: '该会话没有停止记录' };
  }

  cancel(id: string, info = this.p.stops?.get(id)) {
    if (!info || this.host.flow(id).quota || (info.state === 'stopped' && info.retryAt === undefined)) return;
    return this.p.stops?.replaceIfCurrent(id, info, {
      kind: info.kind, reason: info.reason, ...(info.cwd && { cwd: info.cwd }),
      ...(info.account && { account: info.account }), ...(info.suggest && { suggest: info.suggest }),
      ...(info.resetsAt !== undefined && { resetsAt: info.resetsAt }), attempts: info.attempts, state: 'stopped', at: info.at,
    });
  }

  async execute(id: string, expected: StopInfo, restored?: Restored, automatic = false): Promise<Result> {
    const { stops, dual, retrying, runners, cwdOf, sessions, sessionStore } = this.p;
    const epoch = this.actions.epoch();
    const paused = () => this.closed || epoch !== this.actions.epoch() || this.drains.isDraining(id) || this.drains.isHolding(id);
    const changed = { ok: false, error: '会话状态已变更' };
    const busy = { ok: false, error: '会话正在执行中，无法重试' };
    if (!stops || this.closed) return { ok: false, error: '服务正在关闭' };
    const turn = dual.local.store.inflightTurnId(id);
    const permit = () => dual.local.store.inflightTurnId(id) === turn && !this.recovery.retireInterrupted(id, turn);
    while (!restored) {
      const decision = this.drains.admit(id, 'retry');
      if (decision.action === 'wait') {
        if (!await this.drains.waitReplacement(id)) return changed;
        continue;
      }
      if (decision.action === 'reject' && !this.drains.occupants(id).includes('unknown')) return { ok: false, error: decision.error };
      break;
    }
    if (paused()) return { ok: false, error: '服务正在关闭' };
    if (retrying.has(id)) return { ok: false, error: '正在重试中' };
    if (!stops.isCurrent(id, expected)) return { ok: false, error: '停止记录已变更' };
    if (dual.local.mailbox.hasBlockedDelivery(id)) {
      await this.recovery.resumeSession(id, 'deliver-only', 'restart');
      const decision = this.drains.admit(id, 'retry');
      return dual.local.mailbox.hasBlockedDelivery(id) && decision.action === 'reject'
        ? { ok: false, error: decision.error } : { ok: true };
    }
    if (!permit()) return changed;
    const concurrency = expected.kind === 'concurrency';
    if (!this.idle(id, restored, expected)) return busy;
    retrying.add(id);
    let written: StopInfo | undefined;
    let delivery: ReturnType<Retry['delivery']> | undefined;
    let runner: V2MainEngine | undefined;
    try {
      const account = this.actions.account(id);
      const current = runners.get(id);
      const bound = () => {
        const live = this.actions.account(id);
        return live?.id === account?.id && live?.dir === account?.dir;
      };
      let cwd = cwdOf.get(id) ?? current?.cwd ?? expected.cwd;
      if (!cwd && sessions?.findCwd) {
        try { cwd = (await sessions.findCwd(id)) ?? undefined; } catch { /* 查不到按放弃处理 */ }
      }
      // 借号切回的续跑不拦自己；新建执行器的 starting 也不是另一轮。
      const check = (owner?: V2MainEngine) => decide(this.drains.occupants(id).filter(f =>
        !(restored && f === 'quota-compact') && !(f === 'turn' && owner?.status === 'starting' && runners.get(id) === owner)), 'retry');
      for (;;) {
        const decision = check();
        if (decision.action === 'reject') return { ok: false, error: decision.error };
        if (decision.action !== 'wait') break;
        if (!await this.drains.waitReplacement(id)) return changed;
      }
      if (paused() || !permit() || this.p.purging(id) || !stops.isCurrent(id, expected) || current !== runners.get(id) ||
          (cwdOf.has(id) && cwdOf.get(id) !== cwd) || !bound()) return changed;
      if (!cwd) {
        stops.replaceIfCurrent(id, expected, retryAttempt(expected, undefined, this.p.now()));
        return { ok: false, error: '找不到会话的工作目录' };
      }
      cwdOf.set(id, cwd);
      if (!this.idle(id, restored, expected)) return busy;
      const config = sessionStore.configOf(id) ?? await this.p.resolveConfig?.(id, cwd) ?? this.p.fallback(id);
      if (!this.idle(id, restored, expected)) return busy;
      const aligned = this.actions.align(id, config);
      if (!bound() || paused() || !permit() || !stops.isCurrent(id, expected)) return changed;
      if (automatic && concurrency && !this.concurrencyGate.tryAcquire(account?.id ?? this.actions.defaultAccount, this.p.now())) return busy;
      const owner = runner = this.p.acquire(id, cwd, aligned);
      let rejection: string | undefined;
      let replacing: Promise<void> | undefined;
      const ready = () => {
        if (!permit()) return false;
        this.actions.check(id, owner);
        const decision = check(owner);
        if (decision.action === 'reject') rejection = decision.error;
        if (decision.action === 'wait') replacing = this.drains.replacement(id);
        if (decision.action !== 'allow') return false;
        return bound() && owner.cwd === cwd && owner.accountId === (account?.id ?? this.actions.defaultAccount) &&
          cwdOf.get(id) === cwd && runners.get(id) === owner && !owner.exited && !paused() && !this.p.purging(id) &&
          !this.host.flow(id).handoff && (restored ? this.actions.restored(id, restored) && !restored.cancelled : !this.host.flow(id).quota) &&
          (concurrency || !this.p.dots.hasBackground(id)) && !this.actions.delegate(id, concurrency) && !this.recovery.hasPendingResume(id) &&
          !owner.promptItems().length && (owner.status === 'idle' || owner.status === 'starting') &&
          !!written && stops.isCurrent(id, written);
      };
      if (paused() || !bound() || !permit()) return changed;
      written = stops.replaceIfCurrent(id, expected, retryAttempt(expected, cwd, this.p.now()));
      if (!written) return changed;
      delivery = this.delivery(id, written);
      delivery.bind(owner);
      for (;;) {
        replacing = undefined;
        if (ready() && await owner.retryHead(retryPromptText(expected.kind), aligned, ready)) break;
        if (rejection || !replacing || dual.local.mailbox.hasBlockedDelivery(id)) throw new Error(rejection ?? '会话状态已变更，重试未发送');
        // 不在引擎串行链中等待它退出。
        if (!await this.drains.waitReplacement(id, replacing)) throw new Error('会话状态已变更，重试未发送');
      }
      if (paused() || !bound() || !stops.isCurrent(id, written)) return changed;
      this.actions.release(id);
      return { ok: true };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      const held = delivery?.held;
      if (delivery && held && !this.closed && stops.isCurrent(id, held)) {
        const { mailbox, store } = dual.local;
        const pending = store.receipts.blocked(id)[0];
        if (!pending) {
          // 引擎已明确报停时保留本次失败，不还原投递前的旧排期。
          if (held === written) stops.replaceIfCurrent(id, held, restored ? { ...expected, error, at: this.p.now() } : expected);
        } else {
          // 活驱动仍可补报开轮。等本次实例真正退出，再把仍未决的同一预留交给用户。
          if (mailbox.isDelivering(pending.attempt) && runner && store.receipts.systemHead(id, pending.attempt) === pending.item.messageId) {
            runner.shutdown();
            try { await runner.whenClosed(); }
            catch {
              const reason = '重试投递未确认，原进程未能关闭，请重启后核对';
              if (!this.closed && delivery.held) stops.replaceIfCurrent(id, delivery.held, { ...delivery.held, state: 'stopped', reason });
              return { ok: false, error: reason };
            }
          }
          if (!paused() && delivery.held && stops.isCurrent(id, delivery.held) && store.receipts.blocked(id)[0]?.attempt === pending.attempt &&
              !mailbox.isDelivering(pending.attempt)) {
            mailbox.awaitSettlement(id);
            this.undelivered(id, delivery.held, restored);
            this.p.queue(id);
          }
        }
      }
      return { ok: false, error };
    } finally { delivery?.release(); retrying.delete(id); }
  }
}
