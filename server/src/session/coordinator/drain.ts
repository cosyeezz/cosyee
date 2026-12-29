// 服务端排空控制器：服务计划重启前编排主会话与委派任务在安全点停下，记录状态供重启后自动续接。
import type { DrainReason } from '../../claude/runnerTypes.js';
import type { MainEngine } from '../../engine/types.js';
import type { DotState } from '../../state.js';
import type { SessionMailbox } from '../mailbox.js';
import { decide, type Held, type Options, type Request } from './occupancy.js';
import type { HoldReason } from '../types.js';
import { advanceDrain, atBoundary, beginDrain, cancelDrainEffects, DEFAULT_DRAIN_TIMEOUT_MS } from './drainPolicy.js';

export type SessionDrainOutcome = 'idle' | 'waiting-user' | 'tool-boundary' | 'text-done' | 'forced';
type DrainOutcome = SessionDrainOutcome | 'cancelled';
interface DrainSessionsResult {
  cancelled?: boolean;
  sessions: Record<string, DrainOutcome>;
  timedOut: boolean;
}

interface GlobalGate { draining: boolean; holding: boolean }
export type GateView = Pick<DrainGate, 'reason' | 'holding' | 'subscribe' | 'boundary' | 'thresholdChanged'>;

export class DrainGate {
  private listeners = new Set<() => void>();
  thresholdChanged?: (runner: Runner, turnId?: string) => void;
  owner?: symbol;
  local?: DrainReason;
  handoff = false;
  closing = false;
  constructor(private readonly global: GlobalGate) {}
  get reason() { return this.closing ? undefined : this.global.draining ? 'restart' : this.local ?? (this.handoff ? 'handoff' : undefined); }
  get holding() { return this.global.holding || !!this.local; }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  dispose() { this.thresholdChanged = undefined; this.listeners.clear(); }
  notify() { for (const fn of this.listeners) fn(); }
  boundary(facts: Omit<Parameters<typeof atBoundary>[0], 'reason'>) {
    return this.reason ? atBoundary({ ...facts, reason: this.reason }) : 'wait';
  }
}

type Runner = Pick<MainEngine, 'alive' | 'cwd' | 'status' | 'phase' | 'phaseToolUseId' | 'awaitingBackground' |
  'promptItems' | 'interrupt'> & { readonly turnId?: string; suspendTurn(): void };
export interface DrainPorts {
  drainingChanged?(): void;
  runners: ReadonlyMap<string, Runner>;
  mailbox(): Pick<SessionMailbox, 'holdReasons' | 'setFlowHolds' | 'pendingSessions' | 'hasPending' | 'directoryPending'> | undefined;
  dots(): Pick<DotState, 'markInflight' | 'clearInflight' | 'getInflight'>;
  flow(id: string): { switching: boolean; handoff: boolean; quota: boolean; paused: boolean; compact: boolean;
    purge?: boolean; exclusive?: string; replacing?: Promise<void>; internalSwitch?: boolean; nativeCompact?: boolean; coldHandoff?(): boolean; unknown?(): boolean };
  abort(id: string): void;
  wake(id?: string): void;
  drop(id: string): void;
  release(id: string): void;
  delegateIds(): Iterable<string>;
  flush(id: string): void;
  now(): number;
}

type Scope = 'single' | 'global';
type Event = Parameters<typeof advanceDrain>[1];
type Result = { outcome: DrainOutcome; timedOut: boolean };
interface Wait {
  runner: Runner;
  turnId?: string;
  state: ReturnType<typeof beginDrain>;
  timer?: NodeJS.Timeout;
  finish(result: Result): void;
}

export class Drains {
  private global = { draining: false, holding: false };
  private gates = new Map<string, DrainGate>();
  private flows = new Set<string>();
  private records = new Map<string, SessionDrainOutcome>();
  private waits = new Map<string, Map<Scope, Wait>>();
  private singles = new Map<string, Promise<DrainOutcome>>();
  private all?: Promise<DrainSessionsResult>;
  protected closed = false;
  constructor(protected readonly ports: DrainPorts, private readonly onReleased: (id: string) => void) {}
  private readonly closing = new Set<() => void>();
  onDispose(listener: () => void) {
    if (this.closed) listener();
    else this.closing.add(listener);
    return () => this.closing.delete(listener);
  }
  get draining() { return this.global.draining; }
  get holdingForRestart() { return this.global.holding; }
  isDraining(id: string) { return this.draining || !!this.gates.get(id)?.local; }
  isHolding(id: string) { return this.holdingForRestart || !!this.gates.get(id)?.holding; }
  occupants(id: string, pending = true): Held[] {
    const f = this.ports.flow(id);
    const held: Held[] = [];
    if (f.purge) held.push('purge');
    if (f.exclusive) held.push({ exclusive: f.exclusive });
    if (f.quota) held.push('quota-compact');
    const recovering = this.pendingFlows.get(id);
    if (f.handoff || recovering?.has('handoff') || f.coldHandoff?.()) held.push('handoff');
    const switching = f.switching || recovering?.has('switch');
    if (switching && !f.internalSwitch) held.push('switch-account');
    if (f.replacing && !switching) held.push('replace');
    const local = this.gates.get(id)?.local;
    if (this.draining || this.holdingForRestart || (local && !(local === 'account' && switching))) held.push('drain');
    if (!f.quota && (f.compact || f.nativeCompact)) held.push(f.compact ? 'compact' : 'native-compact');
    const status = this.ports.runners.get(id)?.status;
    if (status === 'running' || status === 'starting') held.push('turn');
    if (pending && f.unknown?.()) held.push('unknown');
    return held;
  }

  admit(id: string, request: Request, options?: Options) {
    return decide(this.occupants(id), request, options);
  }

  replacement(id: string) { return this.ports.flow(id).replacing; }

  // 正常替换先撤登记再唤醒；没有等待对象或旧登记未撤时，不在微任务里空转。
  async waitReplacement(id: string, pending = this.replacement(id)) {
    if (!pending) return false;
    await pending;
    return this.replacement(id) !== pending;
  }

  waiting(id: string) { return this.waits.has(id); }
  switching(id: string) { return this.singles.has(id) && this.gates.get(id)?.local === 'account'; }
  protectedInflight(id: string) { return this.closed || this.isDraining(id) || this.records.has(id); }
  private gate(id: string) {
    let gate = this.gates.get(id);
    if (!gate) {
      gate = new DrainGate(this.global);
      if (!this.closed) this.gates.set(id, gate);
    }
    return gate;
  }
  openGate(id: string): GateView {
    this.syncFlowHolds(id, false);
    return this.gate(id);
  }
  pauseHandoff(id: string, active: boolean) {
    const gate = this.gate(id);
    gate.handoff = active;
    this.syncFlowHolds(id);
    gate.notify();
  }
  retainSwitch(id: string) {
    this.cancelThreshold(id);
    const gate = this.gate(id);
    gate.owner = undefined;
    gate.local = 'account';
    this.syncFlowHolds(id, false);
    gate.notify();
  }
  readonly pendingFlows = new Map<string, Set<'handoff' | 'switch'>>();

  takeFlow(id: string, kind: 'handoff' | 'switch', wake = true) {
    const pending = this.pendingFlows.get(id);
    if (pending?.delete(kind) && !pending.size) this.pendingFlows.delete(id);
    this.syncFlowHolds(id, wake);
  }

  syncFlowHolds(id: string, wake = true) {
    if (this.closed) return;
    const flow = this.ports.flow(id);
    const gate = this.gates.get(id);
    const reasons = new Set<HoldReason>();
    if (this.isHolding(id) || this.isDraining(id) || flow.quota || flow.paused || flow.exclusive || flow.replacing) reasons.add('restart');
    const pending = this.pendingFlows.get(id);
    if (gate?.local === 'account' || flow.switching || pending?.has('switch')) reasons.add('switch');
    if (pending && this.ports.mailbox()?.holdReasons(id).includes('restart')) reasons.add('restart');
    if (gate?.local === 'handoff' || gate?.handoff || flow.handoff || pending?.has('handoff')) reasons.add('handoff');
    if (flow.quota) reasons.add('compact');
    if (reasons.size) this.flows.add(id);
    else if (!this.flows.delete(id)) return;
    this.ports.mailbox()?.setFlowHolds(id, reasons, wake);
    if (!reasons.size) this.onReleased(id);
  }
  private ids() {
    return new Set([...this.ports.runners.keys(), ...this.flows, ...this.gates.keys(), ...(this.ports.mailbox()?.pendingSessions() ?? [])]);
  }
  setHoldForRestart(enabled: boolean) {
    if (this.closed || enabled === this.global.holding) return;
    this.global.holding = enabled;
    for (const id of this.ids()) {
      this.syncFlowHolds(id);
      this.gates.get(id)?.notify();
    }
    if (!enabled) this.ports.wake();
  }
  private facts(r: Runner) {
    return { phase: r.phase, toolUseId: r.phaseToolUseId, awaitingBackground: r.awaitingBackground };
  }
  private wait(id: string, scope: Scope, runner: Runner, reason: DrainReason, timeoutMs?: number, force?: boolean) {
    let finish!: Wait['finish'];
    const promise = new Promise<Result>(resolve => { finish = resolve; });
    const idle = !runner.alive || runner.status === 'idle';
    const state = beginDrain({ ...this.facts(runner), idle, prompt: !idle && !!runner.promptItems().length },
      this.ports.now(), reason, timeoutMs, force);
    let group = this.waits.get(id);
    if (!group) this.waits.set(id, group = new Map());
    const wait = { runner, turnId: runner.turnId, state, finish };
    group.set(scope, wait);
    this.advance(id, scope, wait);
    return promise;
  }
  private advance(id: string, scope: Scope, w: Wait, event?: Event) {
    const group = this.waits.get(id);
    if (group?.get(scope) !== w) return;
    const r = w.runner;
    if (event && event.type !== 'cancel' && event.type !== 'exit' &&
        (this.ports.runners.get(id) !== r || (w.turnId && r.turnId && w.turnId !== r.turnId))) event = { type: 'cancel' };
    if (event) w.state = advanceDrain(w.state, event);
    const state = w.state;
    clearTimeout(w.timer);
    if (state.outcome === 'waiting') {
      if (state.reason === 'threshold') return;
      w.timer = setTimeout(() => this.advance(id, scope, w, { type: 'tick', now: this.ports.now(), runner: this.facts(r) }),
        Math.max(0, state.checkAt - this.ports.now()));
      w.timer.unref?.();
      return;
    }
    group.delete(scope);
    if (!group.size) this.waits.delete(id);
    const outcome = state.outcome;
    const result = { outcome, timedOut: state.outcome === 'forced' && state.timedOut };
    w.finish(result);
    if (outcome === 'cancelled') return;
    // 任一时限到达，两个观察者共享同一次停机；取消则只撤自己的观察者。
    for (const [other, wait] of group) if (wait.runner === r && wait.turnId === w.turnId) {
      clearTimeout(wait.timer);
      group.delete(other);
      wait.finish(result);
    }
    if (!group.size) this.waits.delete(id);
    if (state.outcome === 'forced') {
      this.records.set(id, outcome);
      if (event?.type === 'exit') return;
      this.ports.dots().markInflight(id, r.cwd, state.phase, state.toolUseId);
      this.ports.abort(id);
      if (this.ports.flow(id).compact) r.interrupt();
      else r.suspendTurn();
    } else if (outcome === 'waiting-user') this.ports.dots().markInflight(id, r.cwd, outcome);
    else if (outcome !== 'idle') {
      this.records.set(id, outcome);
      this.ports.dots().markInflight(id, r.cwd, 'drained');
    }
  }
  private signal(id: string, runner: Runner, event: Event, turnId?: string) {
    for (const [scope, w] of this.waits.get(id) ?? []) {
      // 先检验等待者是否仍是当前代。不能先按事件轮次过滤，否则换代后旧 Promise 永远等不到事件。
      if (scope === 'single' && w.state.outcome === 'waiting' && w.state.reason === 'threshold' &&
          (this.ports.runners.get(id) !== w.runner || (w.runner.turnId && w.runner.turnId !== w.turnId) ||
           (runner === w.runner && turnId && turnId !== w.turnId && !runner.turnId))) {
        this.cancelThreshold(id);
        continue;
      }
      if (w.runner === runner && (!turnId || !w.turnId || turnId === w.turnId)) this.advance(id, scope, w, event);
    }
  }
  running(id: string) { this.records.delete(id); }
  waitingUser(id: string, runner: Runner) { this.signal(id, runner, { type: 'waiting-user' }); }
  turnEnd(id: string, runner: Runner, stopped?: boolean, turnId?: string) {
    this.signal(id, runner, { type: stopped ? 'tool-boundary' : 'text-done' }, turnId);
  }
  exit(id: string, runner: Runner) {
    this.signal(id, runner, { type: 'exit', runner: this.facts(runner) });
    const gate = this.gates.get(id);
    const current = this.ports.runners.get(id);
    if (gate && !gate.local && !gate.handoff && (!current || current === runner)) {
      gate.dispose();
      this.gates.delete(id);
    }
  }
  cancelThreshold(id: string) {
    if (this.gates.get(id)?.local === 'threshold') this.cancelSessionDrain(id);
  }
  runnerChanged(id: string) {
    const w = this.waits.get(id)?.get('single');
    if (w && w.runner !== this.ports.runners.get(id)) this.cancelThreshold(id);
  }
  ownsDrain(id: string, owner: symbol) { return this.gates.get(id)?.owner === owner; }
  drainSession(id: string, opts: { reason?: DrainReason; owner?: symbol; timeoutMs?: number; force?: boolean } = {}): Promise<DrainOutcome> {
    if (this.closed) return Promise.resolve('cancelled');
    const current = this.singles.get(id);
    if (current) {
      const w = this.waits.get(id)?.get('single');
      if (opts.force && w) this.advance(id, 'single', w, { type: 'force', runner: this.facts(w.runner) });
      return current;
    }
    const gate = this.gate(id);
    gate.owner = opts.owner;
    const reason = gate.local = opts.reason ?? 'restart';
    this.syncFlowHolds(id);
    const r = this.ports.runners.get(id);
    if (!r) return Promise.resolve('idle');
    if (reason === 'threshold') {
      const expected = r.turnId;
      gate.thresholdChanged = (runner, turnId) => {
        if (runner === r && (!turnId || turnId !== expected)) this.cancelThreshold(id);
      };
    }
    const promise = this.wait(id, 'single', r, reason, opts.timeoutMs, opts.force).then(result => {
      if (this.singles.get(id) !== promise) return 'cancelled' as const;
      gate.thresholdChanged = undefined;
      this.singles.delete(id);
      return result.outcome;
    });
    this.singles.set(id, promise);
    gate.notify();
    return promise;
  }
  drainSessions(opts: { timeoutMs?: number } = {}): Promise<DrainSessionsResult> {
    if (this.closed) return Promise.resolve({ sessions: {}, timedOut: false, cancelled: true });
    if (this.all) return this.all;
    const wasDraining = this.global.draining;
    this.global.draining = this.global.holding = true;
    if (!wasDraining) this.ports.drainingChanged?.();
    for (const id of this.ids()) this.syncFlowHolds(id);
    const sessions: DrainSessionsResult['sessions'] = {};
    let timedOut = false, cancelled = false;
    const pending = [...this.ports.runners].map(async ([id, runner]) => {
      const result = await this.wait(id, 'global', runner, 'restart', opts.timeoutMs);
      sessions[id] = result.outcome;
      timedOut ||= result.timedOut;
      cancelled ||= result.outcome === 'cancelled';
    });
    const all = this.all = Promise.all(pending).then(() => {
      if (this.all === all) this.all = undefined;
      else cancelled = true;
      return { sessions, timedOut, ...(cancelled && { cancelled }) };
    });
    for (const gate of this.gates.values()) gate.notify();
    return all;
  }
  private cancel(id: string, scope: Scope, release = true) {
    const w = this.waits.get(id)?.get(scope);
    if (w) this.advance(id, scope, w, { type: 'cancel' });
    const r = this.ports.runners.get(id);
    const effects = cancelDrainEffects({ outcome: this.records.get(id) ?? 'idle', stillDraining: this.isDraining(id),
      stillHolding: this.isHolding(id), idle: !r?.alive || r.status === 'idle', release,
      inflight: this.records.has(id) ? this.ports.dots().getInflight(id)?.phase ?? null : null });
    if (effects.clearInflight) this.ports.dots().clearInflight(id);
    if (!this.isDraining(id)) this.records.delete(id);
    this.syncFlowHolds(id, release);
    this.gates.get(id)?.notify();
    if (!r && !this.gates.get(id)?.local && !this.gates.get(id)?.handoff) this.gates.delete(id);
    if (effects.releaseRestart && !this.closed) {
      if (r || scope === 'single') this.ports.drop(id);
      this.ports.release(id);
    }
  }
  cancelSessionDrain(id: string, opts?: { release?: boolean }) {
    const gate = this.gates.get(id);
    if (!gate?.local) return;
    gate.thresholdChanged = undefined;
    gate.owner = undefined;
    gate.local = undefined;
    this.singles.delete(id);
    this.cancel(id, 'single', opts?.release);
    if (!this.closed) {
      this.ports.wake(id);
      if (opts?.release !== false && !this.isHolding(id) && !this.isDraining(id)) this.ports.flush(id);
    }
  }
  cancelDrainSessions() {
    if (!this.draining && !this.holdingForRestart) return;
    const wasDraining = this.global.draining;
    this.global.draining = this.global.holding = false;
    if (wasDraining) this.ports.drainingChanged?.();
    this.all = undefined;
    for (const id of new Set([...this.ids(), ...this.records.keys(), ...this.waits.keys()])) this.cancel(id, 'global');
    if (!this.closed) {
      this.ports.wake();
      for (const id of this.ports.delegateIds()) if (!this.isDraining(id)) this.ports.flush(id);
    }
  }
  forget(id: string) {
    for (const [scope, w] of this.waits.get(id) ?? []) this.advance(id, scope, w, { type: 'cancel' });
    this.singles.delete(id);
    this.pendingFlows.delete(id);
    this.flows.delete(id);
    this.records.delete(id);
    this.gates.get(id)?.dispose();
    this.gates.delete(id);
  }
  dispose() {
    this.closed = true;
    this.pendingFlows.clear();
    // 未到安全点就被关闭，不能让引擎再无限等待一次自然排空。已结算的仍按原方式关闭。
    for (const id of this.waits.keys()) {
      const gate = this.gates.get(id);
      if (gate) gate.closing = true;
      this.forget(id);
    }
    for (const gate of this.gates.values()) {
      if (gate.handoff) gate.closing = true;
      gate.dispose();
    }
    this.gates.clear();
    this.singles.clear();
    this.flows.clear();
    this.records.clear();
    this.all = undefined;
    this.global = { draining: false, holding: false };
    for (const listener of this.closing) listener();
    this.closing.clear();
    return Promise.resolve();
  }
}

interface DrainPort {
  onDispose?(listener: () => void): () => void;
  setHoldForRestart(enabled: boolean): void;
  drainSessions(opts?: { timeoutMs?: number }): Promise<DrainSessionsResult>;
  cancelDrainSessions(): void;
}

export interface DrainDelegates {
  drain(opts: { timeoutMs: number }): Promise<unknown>;
  cancelDrain(): void;
}

export interface DrainControllerDeps {
  manager: DrainPort;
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
  sessions: Record<string, DrainOutcome>;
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
  unsubscribe?: () => void;
}

function delegatesTimedOut(report: unknown): boolean {
  if (!report || typeof report !== 'object') return false;
  const r = report as Record<string, unknown>;
  if (r.timedOut === true) return true;
  if (Array.isArray(r.forced) && r.forced.length > 0) return true;
  return false;
}

export class DrainController {
  private readonly manager: DrainPort;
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

    const observed = sessionsP.then(result => {
      if (result.cancelled && this.currentRun === run) this.cancel();
      return result;
    });
    run.promise = Promise.all([observed, delegatesP]).then(([sessionsRes, delegatesRes]) => {
      run.unsubscribe?.();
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
    // 主会话可能已经停稳，但委派仍在等待，关停也要撤销这次重启。
    run.unsubscribe = this.manager.onDispose?.(() => this.cancel());
    return run.promise;
  }

  /** 放弃排空，恢复正常（关 hold、放行 held 消息与被压住的续轮、委派 cancelDrain） */
  cancel(): void {
    if (!this.currentRun && !this._state.active) return;
    if (this.currentRun) {
      this.currentRun.unsubscribe?.();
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
