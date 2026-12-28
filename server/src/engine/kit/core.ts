import { randomUUID } from 'node:crypto';
import {
  DEFAULT_PROMPT_COUNTDOWN,
  type CosyeeUserEvent, type PendingPrompt, type PromptCountdownSettings, type PromptReply,
  type QueueItem, type QueueMode, type RunStatus, type SessionConfig, type WaitingDetail,
} from '@cosyee/shared';
import type { InflightPhase } from '../../state.js';
import type { EngineHooks, EngineId } from '../types.js';
import { validateEngineConfig } from '../validate.js';
import {
  DRAIN_STOP_REASONS, SHUTDOWN_PROMPT_DENY_MESSAGE,
  type DrainReason, type RunnerStopInfo, type TurnEndInfo,
} from '../../claude/runner.js';
import { PLAN_APPROVED_NOTE } from '../../claude/notices.js';
import { type PromptStore, sanitizeQuestions } from '../../claude/promptStore.js';
import type { QueuedMessageHeldReason, QueueStore } from '../../claude/queueStore.js';
import { compactDelegates } from '../../claude/compactChecklist.js';
import type { DelegateJobs } from '../../delegate/jobs.js';
import type { DecisionStore } from '../../claude/decisionStore.js';
import { captureInputs, changedInputs, type StartInputSource } from '../../claude/startInputs.js';

const EVENT_BUFFER_MAX = 100_000;
type Json = Record<string, unknown>;
type Item = QueueItem & { held?: QueuedMessageHeldReason; source?: CosyeeUserEvent['source'] };

export interface Delivery {
  id: string;
  config: SessionConfig;
  steer: boolean;
  injected: boolean;
  notes: string[];
  origin?: CosyeeUserEvent['origin'];
  source?: CosyeeUserEvent['source'];
}

/** agy 用 prompt / cancel，pi 用 prompt 或 steer / abort。返回只表示提交，收尾另报 turnEnd。 */
export interface EngineDriver {
  deliver(text: string, opts: Delivery): void | Promise<void>;
  cancel(): void | Promise<void>;
  /** 两端就绪后调用 core.flushSteers() 重试。缺省保留到下一轮。 */
  canSteer?(): boolean;
  /** agy set_mode / pi 扩展切模式，驱动负责与随后投递的消息保序。 */
  setConfig?(config: SessionConfig): void | 'pending';
}

export interface EngineCoreInit {
  sessionId: string;
  engine: Exclude<EngineId, 'claude'>;
  config: SessionConfig;
  hooks: EngineHooks;
  compactWaiting?(): boolean;
  driver: EngineDriver;
  now?: () => number;
  queueStore?: QueueStore;
  promptStore?: PromptStore;
  decisionStore?: DecisionStore;
  delegateJobs?: Pick<DelegateJobs, 'list'>;
  promptCountdown?: () => PromptCountdownSettings;
  inputsChanged?: () => boolean;
  inputSources?: () => readonly StartInputSource[];
}

export type CardRequest = { id?: string; toolUseId?: string; deferred?: boolean } & (
  | { kind: 'question'; input: Json & { questions: unknown[] } }
  | { kind: 'plan'; input: Json & { plan: string; planFilePath?: string } }
  | { kind: 'intent'; understanding: string }
);

export type CardResult =
  | { behavior: 'allow'; updatedInput: Json }
  | { behavior: 'deny'; message: string }
  | { outcome: 'confirmed' | 'timeout' | 'cancelled' }
  | { outcome: 'corrected'; text: string }
  | { pending: true; id: string };

type Resolution = Exclude<CardResult, { pending: true }>;

export class EngineCore {
  readonly sessionId: string;
  private readonly hooks: EngineHooks;
  private readonly now: () => number;
  private readonly queueStore?: QueueStore;
  private readonly promptStore?: PromptStore;
  protected applied: SessionConfig;
  private _status: RunStatus = 'idle';
  private _phase: InflightPhase | null = null;
  private _phaseToolUseId?: string;
  private closed = false;
  private stopping = false;
  private started = false;
  private activeToolUses = new Set<string>();
  private inFlightTools = new Map<string, string>();
  private _bootTools?: string[];
  private _gateAlert?: string;
  private buffer: unknown[] = [];
  private queue: Item[] = [];
  private pending = new Map<string, { config: SessionConfig; origin?: CosyeeUserEvent['origin'] }>();
  private injected = new Map<string, { text: string; config: SessionConfig; nextTurn?: boolean }>();
  private prompts: PendingPrompt[] = [];
  private promptInputs = new Map<string, Json>();
  private waiters = new Map<string, (result: Resolution) => void>();
  private pendingNotes: string[];
  private promptCountdowns = new Map<
    string,
    {
      timer: ReturnType<typeof setTimeout> | null;
      remainingMs: number;
      deadline: number | null;
      cardHeld: boolean;
      paused: boolean;
      onExpire: () => void;
    }
  >();
  /** 排空重启开关：打开后新收到的用户消息存为 held(restart) 落盘，不写 CLI stdin */
  private _holdForRestart = false;
  /** 排空模式：打开后 PreToolUse 拒绝并停止、PostToolUse 返回停止、onResult 不进入 limbo 续轮 */
  private _draining = false;
  private _drainReason: DrainReason = 'restart';
  private _drainStoppedInTurn = false;
  private limbo = false;
  private lastWaitingJson = 'null';
  private delegates = 0;
  private independentJobs = 0;
  private awaited = 0;
  private persistent = 0;
  private seq = 0;
  private interrupted = false;
  private urgent?: string;
  private stopped?: RunnerStopInfo;
  private compacted = false;
  private resumedAfterCompact = false;
  private compactRequested = false;
  private compressionTurn = false;
  private dirty = false;
  private _bootInputs: Record<string, string> | null = null;
  private _lastLiveSig = '';
  private _compactedAt = 0;
  private _liveChangedAt = 0;

  constructor(private readonly init: EngineCoreInit) {
    this.sessionId = init.sessionId;
    this.hooks = init.hooks;
    this.applied = { ...init.config };
    this.now = init.now ?? Date.now;
    this.queueStore = init.queueStore;
    this.promptStore = init.promptStore;
    this.pendingNotes = this.promptStore?.read(this.sessionId).notes.slice() ?? [];
  }

  get status(): RunStatus {
    return this._status;
  }

  /** 当前执行阶段（仅回合进行中有值） */
  get phase(): InflightPhase | null {
    return this._phase;
  }

  /** 当前正在执行的工具调用 id（仅 phase === 'tool-running' 时有值） */
  get phaseToolUseId(): string | undefined {
    return this._phaseToolUseId;
  }


  /** 当前已生效的会话配置（拷贝） */
  get config(): SessionConfig {
    return { ...this.applied };
  }
  get alive(): boolean { return this.started && !this.closed && !this.stopping; }
  get exited(): boolean { return !this.started || this.closed; }
  get compactedAt(): number { return this._compactedAt; }
  get liveChangedAt(): number { return this._liveChangedAt; }
  get bootTools(): string[] | undefined { return this._bootTools ? [...this._bootTools] : undefined; }
  get runningTools(): string[] { return [...new Set(this.inFlightTools.values())]; }
  get gateAlert(): string | undefined { return this._gateAlert; }

  setBootTools(tools: readonly string[]): void {
    this._bootTools = [...tools];
  }

  setGateAlert(alert: string | undefined): void {
    this._gateAlert = alert || undefined;
  }

  /** 记录当前启动输入快照作为基线，清空 dirty 与 liveChangedAt */
  captureBootSnapshot(): void {
    const sources = this.init.inputSources?.();
    this._bootInputs = sources ? captureInputs(sources) : null;
    this.dirty = false;
    this._liveChangedAt = 0;
    this._lastLiveSig = '';
  }

  get resetPending(): boolean {
    if (this.init.inputSources) {
      if (!this._bootInputs) return false;
      return changedInputs(this.init.inputSources(), this._bootInputs).length > 0;
    }
    return this.init.inputsChanged?.() ?? this.dirty;
  }

  /**
   * 对比当前输入与启动快照并同步 _liveChangedAt：
   * - 无差异（如空保存或停用后撤销回启动状态）：清空 _liveChangedAt 与 _lastLiveSig，resetPending 回到 false；
   * - 有差异且签名与上次不同：更新 _liveChangedAt 与 _lastLiveSig；
   * - 重复提交同值配置：保持原 _liveChangedAt 不推迟。
   */
  syncInputsChanged(): boolean {
    if (this.init.inputSources) {
      if (!this._bootInputs) return false;
      const sources = this.init.inputSources();
      const changed = changedInputs(sources, this._bootInputs);
      if (changed.length === 0) {
        this.dirty = false;
        this._liveChangedAt = 0;
        this._lastLiveSig = '';
        return false;
      }
      const current = captureInputs(sources);
      const sig = changed.map((k) => `${k}=${current[k] ?? ''}`).join('&');
      this.dirty = true;
      if (sig !== this._lastLiveSig) {
        this._lastLiveSig = sig;
        this._liveChangedAt = this.now();
      }
      return true;
    }
    this.dirty = true;
    if (this.resetPending) this._liveChangedAt = this.now();
    return this.resetPending;
  }

  markInputsChanged(): void {
    this.syncInputsChanged();
  }

  compactSettled(): void { this.compressionTurn = false; }

  markCompacted(resumedInTurn = false): void {
    this.resumedAfterCompact = resumedInTurn;
    this._compactedAt = this.now();
    this.compacted = true;
  }

  requestCompaction(): void {
    this.resumedAfterCompact = false;
    this.compactRequested = true;
    this.compacted = false;
  }

  compactTasks(): string[] {
    return compactDelegates(this.init.delegateJobs);
  }

  canReset(): boolean {
    return this.alive && this.status === 'idle' && !this.queue.length && !this.injected.size &&
      !this.prompts.length && !this.awaited && !this.persistent && !this.delegates;
  }

  /** 适配器已预启动时调用，首次 send 自启动则等 ready。 */
  start(): void {
    if (this.closed || this.stopping) throw new Error('引擎正在关闭');
    if (!this.started && this._bootInputs === null) this.captureBootSnapshot();
    this.started = true;
  }

  ready(): void {
    if (this.alive && this.status === 'starting') this.setStatus('running');
    this.flushSteers();
  }

  setConfig(config: SessionConfig): void {
    validateEngineConfig(this.init.engine, config);
    // 批准计划后会同步构造后续消息，需立即带上 auto。模型与思考档等驱动确认。
    if (this.init.driver.setConfig?.({ ...config }) === 'pending') {
      this.applied = { ...this.applied, permissionMode: config.permissionMode };
    } else this.applied = { ...config };
  }

  snapshot(): { status: RunStatus; events: unknown[] } {
    return { status: this._status, events: this.buffer.slice() };
  }

  pushExternal(e: Json): void {
    this.pushEvent(e);
  }

  private pushEvent(e: unknown): void {
    // 只缓冲回合内的事件：空闲时的零散事件（切权限模式的 system/status、探针进程启动时的输出等）
    // 若进了缓冲，订阅时会被当成「当前回合」replay，前端据此丢掉历史最后一轮
    const inTurn = this._status === 'starting' || this._status === 'running';
    if (inTurn && this.buffer.length < EVENT_BUFFER_MAX) this.buffer.push(e);
    this.hooks.onEvent(e);
  }

  get holdingForRestart(): boolean {
    return this._holdForRestart;
  }

  /** 开关排空重启模式（供服务排空阶段调用） */
  setHoldForRestart(enabled: boolean): void {
    this._holdForRestart = enabled;
  }

  get awaitingBackground(): boolean { return this.limbo && this.awaited > 0; }
  get draining(): boolean {
    return this._draining;
  }

  /** 开关排空模式（供服务排空或单会话切换账号排空调用）：若已处于 limbo 等续轮，立即结束本轮不再续轮 */
  setDraining(enabled: boolean, reason: DrainReason = 'restart'): void {
    this._draining = enabled;
    if (!enabled) {
      this._drainStoppedInTurn = false;
      this._drainReason = 'restart';
    } else {
      this._drainReason = reason;
      // 切换账号且还在等后台任务结果：继续等任务跑完，不提前收尾
      if (this.limbo && !(reason === 'account' && this.awaited > 0)) {
        this.finishTurn();
      } else if (reason === 'handoff') this.stopAtHandoffBoundary();
    }
  }

  get drainingForHandoff(): boolean {
    return this._drainReason === 'handoff';
  }

  /** 工具结束和下一项开始可能在同一批事件中。等事件处理完，确认没有并行工具再停生成。 */
  private stopAtHandoffBoundary(): void {
    if (!this.drainingForHandoff || this._status !== 'running') return;
    queueMicrotask(() => {
      if (!this.drainingForHandoff || this._status !== 'running' || this.interrupted) return;
      if (this.prompts.length) {
        this.cancelCards(false);
        this.syncPhase();
      }
      if (!this.activeToolUses.size) this.interrupt();
    });
  }

  /** 在工具边界实际拦停时调用。 */
  stopForDrain(): string | undefined {
    if (!this.draining) return;
    this._drainStoppedInTurn = true;
    return DRAIN_STOP_REASONS[this._drainReason];
  }

  clearHeldForRestart(): void {
    if (this.queue.some(q => q.held === 'restart')) this.setQueue(this.queue.filter(q => q.held !== 'restart'));
  }

  private persist(item: Item): void {
    const { id, text, mode, at: createdAt, source } = item;
    this.queueStore?.upsert(this.sessionId, {
      id, text, mode, createdAt, ...(source ? { source } : {}),
      ...(item.held ? { state: 'held', heldReason: item.held } : { state: 'pending' }),
    });
  }

  /** 已交给驱动的 steer 无撤回能力，只收回仍在宿主的用户消息。 */
  reclaimStdinQueued(): QueueItem[] {
    return this.holdQueued('restart');
  }

  protected holdOnCompactStop(): void {
    if (this.interrupted && !this.urgent && !this.draining && !this.holdingForRestart) this.holdQueued('paused');
  }

  private holdQueued(reason: QueuedMessageHeldReason): QueueItem[] {
    const reclaimed: QueueItem[] = [];
    const next = this.queue.map(item => {
      if (item.held || this.pending.get(item.id)?.origin) return item;
      const held: Item = { ...item, held: reason };
      this.persist(held);
      this.pending.delete(item.id);
      const { source: _source, ...view } = held;
      reclaimed.push(view);
      return held;
    });
    if (reclaimed.length) this.setQueue(next);
    return reclaimed;
  }

  queueItems(): QueueItem[] {
    return this.queue.map(({ source: _source, ...q }) => q);
  }

  private setQueue(items: Item[]): void {
    if (items.length === 0 && this.queue.length === 0) return;
    this.queue = items;
    this.hooks.onQueue?.(this.queueItems());
    if (this.limbo) this.emitWaiting();
  }

  /** 按 id 去重插入或更新一条内存队列项 */
  private upsertQueueItem(item: Item): void {
    const idx = this.queue.findIndex((q) => q.id === item.id);
    if (idx >= 0) {
      const next = this.queue.slice();
      next[idx] = item;
      this.setQueue(next);
    } else {
      this.setQueue([...this.queue, item]);
    }
  }

  /** 把一条消息移出排队列表（已开始 / 已完成 / 被取消 / 被拒绝）；返回被移出的记录 */
  private takeQueued(id: string): Item | undefined {
    const i = this.queue.findIndex((q) => q.id === id);
    if (i < 0) return undefined;
    const item = this.queue[i]!;
    this.setQueue(this.queue.filter((_, j) => j !== i));
    return item;
  }


  send(
    text: string,
    config: SessionConfig,
    id?: string,
    mode?: QueueMode,
    origin?: CosyeeUserEvent['origin'],
    source?: CosyeeUserEvent['source'],
  ): void {
    validateEngineConfig(this.init.engine, config);
    const uuid = id || randomUUID();
    const held = this.holdingForRestart && !origin;
    if (held || this.status !== 'idle') {
      if (!held && !this.alive) throw new Error('引擎正在关闭');
      const item: Item = {
        id: uuid, text, mode: mode === 'later' ? 'later' : 'next', at: this.now(),
        ...(held ? { held: 'restart' } : {}), ...(source ? { source } : {}),
      };
      if (!origin) this.persist(item);
      if (!held) this.pending.set(uuid, { config: { ...config }, origin });
      else this.pending.delete(uuid);
      this.upsertQueueItem(item);
      this.flushSteers();
      return;
    }
    this.openTurn(config);
    this.compressionTurn = origin === 'compact-check' || origin === 'compact-presend' || origin === 'compact-request';
    this.pushEvent({
      type: 'cosyee_user', text, at: this.now(), id: uuid, mode: 'start',
      ...(origin ? { origin } : {}), ...(source ? { source } : {}),
    } satisfies CosyeeUserEvent);
    this.deliver(text, { id: uuid, config, steer: false, injected: false, origin, source });
  }

  inject(text: string, config: SessionConfig): void {
    validateEngineConfig(this.init.engine, config);
    const id = randomUUID();
    if (this.status === 'idle') {
      this.openTurn(config);
      this.deliver(text, { id, config, steer: false, injected: true });
    } else if (this.alive) {
      this.injected.set(id, { text, config: { ...config } });
      this.flushSteers();
    } else throw new Error('引擎正在关闭');
  }

  private openTurn(config: SessionConfig): void {
    const fresh = !this.started;
    this.start();
    this.applied = { ...config };
    if (fresh) this.setStatus('starting');
    this.beginTurn();
    if (!fresh) this.setStatus('running');
  }

  private deliver(text: string, opts: Omit<Delivery, 'notes'>): void {
    const seq = this.seq;
    this.applied = { ...opts.config };
    const notes = this.takePendingNotes();
    const failed = (e: unknown) => {
      if (this.seq !== seq || !this.alive || this.limbo || this.status === 'idle') return;
      for (const note of notes) this.addPendingNote(note);
      const reason = e instanceof Error ? e.message : String(e);
      if (opts.steer) {
        // 插话提交失败时原始 prompt 仍在运行。
        this.hooks.onStatus(this.status, reason);
      } else this.turnEnd({ kind: 'fatal', reason });
    };
    try {
      void Promise.resolve(this.init.driver.deliver(text, { ...opts, notes })).catch(failed);
    } catch (e) { failed(e); }
  }

  flushSteers(): void {
    if (this.limbo) return this.resume();
    while (this.alive && this.status === 'running' && !this.draining && !this.interrupted &&
      this.init.driver.canSteer?.()) {
      if (!this.dispatch(true)) break;
    }
  }

  private dispatch(steer: boolean): boolean {
    const item = this.queue.find(q => !q.held && q.id === this.urgent)
      ?? this.queue.find(q => !q.held && q.mode === 'next');
    const injection = [...this.injected].find(([, entry]) => !steer || !entry.nextTurn);
    if (!item && injection) {
      const [id, { text, config }] = injection;
      this.injected.delete(id);
      if (!steer) this.beginTurn();
      this.deliver(text, { id, config, steer, injected: true });
      return true;
    }
    const q = item ?? (!steer ? this.queue.find(q => !q.held) : undefined);
    if (!q) return false;
    const { id, text, mode, source } = q;
    const { config, origin } = this.pending.get(id)!;
    this.pending.delete(id);
    this.queueStore?.updateState(this.sessionId, id, 'started');
    this.takeQueued(id);
    if (!steer) this.beginTurn();
    this.pushEvent({ type: 'cosyee_user', text, id, mode, at: this.now(), ...(source ? { source } : {}) });
    this.deliver(text, { id, config, steer, injected: false, origin, source });
    return true;
  }

  async cancelQueued(id: string): Promise<{ ok: boolean; text?: string }> {
    const item = this.queue.find(q => q.id === id);
    if (!item) return { ok: false };
    this.queueStore?.remove(this.sessionId, id);
    this.pending.delete(id);
    this.takeQueued(id);
    return { ok: true, text: item.text };
  }

  async sendNow(id: string): Promise<{ ok: boolean; state?: string }> {
    const item = this.queue.find(q => q.id === id);
    if (!item) return { ok: false, state: 'nothing_waiting' };
    if (item.held) return { ok: false, state: 'held' };
    this.urgent = id;
    this.interrupt();
    return { ok: true };
  }


  addPendingNote(note: string): void {
    if (!note) return;
    if (!this.pendingNotes.includes(note)) this.pendingNotes.push(note);
    this.promptStore?.addNote(this.sessionId, note);
  }
  takePendingNotes(): string[] {
    const notes = new Set([...this.pendingNotes, ...(this.promptStore?.takeNotes(this.sessionId) ?? [])]);
    this.pendingNotes = [];
    return [...notes];
  }

  recordDecision(text: string, replace = false) {
    const store = this.init.decisionStore;
    if (!store) return { ok: false as const, error: '纪要存储未启用' };
    const result = replace ? store.replaceAll(this.sessionId, text, this.now()) : store.append(this.sessionId, text, this.now());
    if (result.ok) this.hooks.onDecisions?.(result.items);
    return result;
  }

  promptItems(): PendingPrompt[] {
    return this.prompts.map((p) => ({ ...p }));
  }

  private notifyPrompts(): void {
    this.hooks.onPrompts?.(this.promptItems());
  }

  private clearPrompts(opts: { persist?: boolean } = {}): void {
    this.clearAllPromptCountdowns();
    if (this.prompts.length === 0) return;
    const prev = this.prompts;
    this.prompts = [];
    this.promptInputs.clear();
    if (opts.persist !== false && this.promptStore) {
      for (const p of prev) {
        if (p.kind !== 'intent') this.promptStore.removePrompt(this.sessionId, p.id);
      }
    }
    this.notifyPrompts();
  }

  private dropPrompt(id: string, opts: { persist?: boolean } = {}): void {
    this.clearPromptCountdown(id);
    const i = this.prompts.findIndex((p) => p.id === id);
    if (opts.persist !== false) this.promptStore?.removePrompt(this.sessionId, id);
    if (i < 0) return;
    this.prompts = this.prompts.filter((_, j) => j !== i);
    this.promptInputs.delete(id);
    this.notifyPrompts();
    if (!this.closed && (this._status === 'running' || this._status === 'starting')) {
      this.syncPhase();
    }
  }

  private intentExpire(id: string): void {
    this.resolveIntent(id, { outcome: 'timeout' });
  }

  private planExpire(id: string): void {
    if (!this.waiters.has(id)) return;
    const cur = this.prompts.find(x => x.id === id);
    if (cur?.kind !== 'plan' || cur.stale) return;
    this.hooks.onPlanAutoApproved?.(id, cur.toolUseId);
    if (this.reply(id, { kind: 'approve' })) this.hooks.onMode?.('auto');
  }

  retimePrompt(id: string, seconds: number): boolean {
    if (!Number.isInteger(seconds) || (seconds !== 0 && (seconds < 10 || seconds > 1800))) return false;
    const idx = this.prompts.findIndex(p => p.id === id);
    const cur = this.prompts[idx];
    if (cur?.kind !== 'intent' && (cur?.kind !== 'plan' || cur.stale)) return false;

    const cardHeld = this.promptCountdowns.get(id)?.cardHeld ?? false;
    const onExpire = cur.kind === 'intent' ? () => this.intentExpire(id) : () => this.planExpire(id);
    const countdown = this.startPromptCountdown(id, seconds, onExpire, cardHeld);
    const { remainingMs: _drop, ...rest } = cur;
    const next = this.prompts.slice();
    next[idx] = { ...rest, ...countdown };
    this.prompts = next;
    this.notifyPrompts();
    return true;
  }

  private startPromptCountdown(
    id: string,
    seconds: number,
    onExpire: () => void,
    cardHeld = false,
  ): { remainingMs?: number; seconds: number; deadline: number | null; held: boolean; paused: boolean } {
    this.clearPromptCountdown(id);
    if (seconds <= 0) return { seconds: 0, deadline: null, held: false, paused: false };
    const ms = seconds * 1000;
    if (cardHeld) {
      this.promptCountdowns.set(id, { timer: null, remainingMs: ms, deadline: null, cardHeld, paused: false, onExpire });
      return { seconds, deadline: null, held: true, paused: false, remainingMs: ms };
    }
    const deadline = this.now() + ms;
    const timer = setTimeout(() => {
      const cur = this.promptCountdowns.get(id);
      if (!cur || cur.cardHeld || cur.paused) return;
      this.promptCountdowns.delete(id);
      onExpire();
    }, ms);
    this.promptCountdowns.set(id, { timer, remainingMs: ms, deadline, cardHeld: false, paused: false, onExpire });
    return { seconds, deadline, held: false, paused: false };
  }

  private clearPromptCountdown(id: string): void {
    const entry = this.promptCountdowns.get(id);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    this.promptCountdowns.delete(id);
  }

  private clearAllPromptCountdowns(): void {
    for (const entry of this.promptCountdowns.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.promptCountdowns.clear();
  }

  /** 暂停或恢复待处理确认卡（intent / plan）的倒计时；manual=true 改手动暂停，否则改卡内 hold；无倒计时或不存在返回 false */
  holdPrompt(id: string, hold: boolean, manual = false): boolean {
    const idx = this.prompts.findIndex((p) => p.id === id && (p.kind === 'intent' || p.kind === 'plan'));
    if (idx < 0) return false;
    const entry = this.promptCountdowns.get(id);
    if (!entry) return false;
    const prevHeld = entry.cardHeld || entry.paused;
    const prevPaused = entry.paused;
    const prevCardHeld = entry.cardHeld;
    if (manual) entry.paused = hold;
    else entry.cardHeld = hold;
    if (entry.paused === prevPaused && entry.cardHeld === prevCardHeld) return true;
    const nowHeld = entry.cardHeld || entry.paused;
    if (!prevHeld && nowHeld) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
      entry.remainingMs = Math.max(0, (entry.deadline ?? this.now()) - this.now());
      entry.deadline = null;
    } else if (prevHeld && !nowHeld) {
      const ms = Math.max(0, entry.remainingMs);
      const deadline = this.now() + ms;
      entry.deadline = deadline;
      entry.timer = setTimeout(() => {
        const cur = this.promptCountdowns.get(id);
        if (!cur || cur.cardHeld || cur.paused) return;
        this.promptCountdowns.delete(id);
        entry.onExpire();
      }, ms);
    }
    const cur = this.prompts[idx]!;
    const next = this.prompts.slice();
    if (nowHeld) {
      next[idx] = { ...cur, held: true, paused: entry.paused, deadline: null, remainingMs: entry.remainingMs } as PendingPrompt;
    } else {
      const { remainingMs: _drop, ...rest } = cur as PendingPrompt & { remainingMs?: number };
      next[idx] = { ...rest, held: false, paused: false, deadline: entry.deadline } as PendingPrompt;
    }
    this.prompts = next;
    this.notifyPrompts();
    return true;
  }

  /** deferred 工具立即拿到 pending，实际回应作为下一轮隐藏消息送达。 */
  openCard(card: CardRequest): Promise<CardResult> {
    const id = card.id ?? randomUUID();
    if (this.waiters.has(id)) throw new Error('重复的卡片 id');
    if (this.closed || this.stopping || this.interrupted) {
      return Promise.resolve(card.kind === 'intent' ? { outcome: 'cancelled' } :
        { behavior: 'deny', message: this.interrupted ? 'The user interrupted.' : SHUTDOWN_PROMPT_DENY_MESSAGE });
    }
    const { toolUseId } = card;
    const at = this.now();
    const settings = this.init.promptCountdown?.() ?? DEFAULT_PROMPT_COUNTDOWN;
    let prompt: PendingPrompt;
    if (card.kind === 'intent') {
      const understanding = card.understanding.trim();
      if (!understanding) throw new Error('understanding 不能为空');
      const { seconds, deadline, held } = this.startPromptCountdown(id, settings.intentSeconds, () => this.intentExpire(id));
      prompt = { kind: 'intent', id, ...(toolUseId ? { toolUseId } : {}), at, understanding, seconds, deadline, held };
    } else {
      const input = { ...card.input };
      if (card.kind === 'question') {
        const questions = sanitizeQuestions(card.input.questions);
        if (!questions.length) throw new Error('questions 不能为空');
        prompt = { kind: 'question', id, toolUseId, questions, at };
      } else {
        const countdown = settings.planSeconds > 0 ? this.startPromptCountdown(id, settings.planSeconds, () => this.planExpire(id)) : {};
        const { plan, planFilePath } = card.input;
        prompt = { kind: 'plan', id, toolUseId, plan, planFilePath, at, ...countdown };
      }
      this.promptInputs.set(id, input);
      this.promptStore?.upsertPrompt(this.sessionId, {
        id, kind: prompt.kind, ...(toolUseId ? { toolUseId } : {}), input, createdAt: at,
      });
    }
    const result = new Promise<CardResult>(resolve => {
      if (card.deferred) {
        resolve({ pending: true, id });
        this.waiters.set(id, response => {
          if (this.interrupted || this.stopping || this.closed) return;
          const text = 'User confirmation result: ' + JSON.stringify({ id, toolUseId, kind: card.kind, response });
          if (this.draining || this.holdingForRestart) this.addPendingNote(text);
          else if (this.status === 'idle') this.inject(text, this.config);
          else {
            // 当前工具可能仍未返回，不能把确认当作同轮 steer。
            this.injected.set(randomUUID(), { text, config: this.config, nextTurn: true });
            if (this.limbo) this.resume();
          }
        });
      } else this.waiters.set(id, resolve);
    });
    this.prompts = [...this.prompts, prompt];
    this.notifyPrompts();
    if (this.status !== 'idle') this.syncPhase();
    return result;
  }

  private respondPrompt(id: string, response: Resolution): void {
    const resolve = this.waiters.get(id);
    this.waiters.delete(id);
    resolve?.(response);
  }

  private resolveIntent(id: string, outcome: Extract<Resolution, { outcome: string }>): boolean {
    if (!this.waiters.has(id)) return false;
    this.dropPrompt(id, { persist: false });
    this.respondPrompt(id, outcome);
    return true;
  }

  /**
   * 回应一个待处理的请求。没有这个 id 或回应类型与请求不符返回 false。
   * approve：放行 ExitPlanMode 并把会话切到 auto（bypassPermissions）。
   */
  reply(id: string, reply: PromptReply): boolean {
    const p = this.prompts.find((x) => x.id === id);
    if (!p || !reply || typeof reply !== 'object') return false;
    if (p.kind === 'intent') {
      if (reply.kind === 'intentConfirm') {
        return this.resolveIntent(id, { outcome: 'confirmed' });
      }
      if (reply.kind === 'intentCorrect' && typeof reply.text === 'string') {
        return this.resolveIntent(id, { outcome: 'corrected', text: reply.text });
      }
      return false;
    }
    const orig = this.promptInputs.get(id) ?? {};
    let response: Resolution;
    let switchToAuto = false;
    if (p.kind === 'question' && reply.kind === 'answer') {
      const a = reply.answers;
      if (!a || typeof a !== 'object' || Array.isArray(a) || !Object.values(a).every((v) => typeof v === 'string')) return false;
      response = { behavior: 'allow', updatedInput: { ...orig, answers: { ...a } } };
    } else if (p.kind === 'question' && reply.kind === 'skip') {
      response = { behavior: 'deny', message: 'The user chose not to answer these questions. Continue with your best judgment.' };
    } else if (p.kind === 'plan' && reply.kind === 'approve') {
      response = { behavior: 'allow', updatedInput: orig };
      switchToAuto = true;
    } else if (p.kind === 'plan' && reply.kind === 'revise') {
      const fb = typeof reply.feedback === 'string' ? reply.feedback.trim() : '';
      // 意见框和主输入框一样能带文件 / 图片（`@"路径"`），但拒绝消息里 CLI 不会展开它们：提示模型自己读
      const files = fb.includes('@"') ? '\n\nFiles referenced as @"path" (including pasted images) were attached by the user; read them with the Read tool.' : '';
      response = {
        behavior: 'deny',
        message: fb
          ? `The user did not approve the plan. Their feedback:\n${fb}${files}`
          : 'The user did not approve the plan. Revise the plan, or ask the user what to change.',
      };
    } else {
      return false;
    }
    this.dropPrompt(id);
    if (switchToAuto) {
      this.setConfig({ ...this.applied, permissionMode: 'auto' });
      this.addPendingNote(PLAN_APPROVED_NOTE);
    }
    this.respondPrompt(id, response);
    return true;
  }

  protected cancelCards(restart: boolean): void {
    for (const p of this.prompts) {
      this.respondPrompt(p.id, p.kind === 'intent' ? { outcome: 'cancelled' } :
        { behavior: 'deny', message: restart ? SHUTDOWN_PROMPT_DENY_MESSAGE : 'The user interrupted.' });
    }
    this.clearPrompts({ persist: !restart });
  }

  interrupt(): void {
    if (!this.alive || this.interrupted) return;
    this.interrupted = true;
    this.compactRequested = false;
    this.cancelCards(false);
    if (this.status === 'idle') {
      this.interrupted = false;
      return;
    }
    if (this.limbo) {
      if (this.urgent) this.resume();
      else this.finishTurn();
      return;
    }
    const seq = this.seq;
    const failed = (error: unknown) => {
      if (this.seq !== seq || !this.interrupted || !this.alive) return;
      // cancel 失败不能令 sendNow 与仍在执行的回合并发。
      this.interrupted = false;
      this.urgent = undefined;
      this.hooks.onStatus(this.status, error instanceof Error ? error.message : String(error));
    };
    try {
      void Promise.resolve(this.init.driver.cancel()).catch(failed);
    } catch (error) { failed(error); }
  }

  /** 驱动在断开传输前调用，保留落盘的待恢复卡。 */
  shutdown(): void {
    this.stopping = true;
    this.cancelCards(true);
  }

  /** 驱动确认退出后调用。 */
  exit(error?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.inFlightTools.clear();
    this.pending.clear();
    this.setQueue([]);
    this.limbo = false;
    this.setBackground(0);
    this.emitWaiting();
    this.cancelCards(true);
    if (this.status !== 'idle') {
      this.interrupted ||= this.stopping;
      if (error && !this.stopping) this.stopped ??= { kind: 'fatal', reason: error };
      this.finishTurn(error);
    } else if (!this.stopping) this.setStatus('exited', error);
    this.hooks.onExit();
  }

  private beginTurn(): void {
    this.seq++;
    this.buffer = [];
    this.interrupted = false;
    this.urgent = undefined;
    this.stopped = undefined;
    this.compacted = false;
    this.resumedAfterCompact = false;
    this.compressionTurn = false;
    this.compactRequested = false;
    this._drainStoppedInTurn = false;
    this.activeToolUses.clear();
    this.inFlightTools.clear();
    this.limbo = false;
    this.emitWaiting();
    this.setPhase(this.prompts.length ? 'waiting-user' : 'generating');
  }

  toolUseStart(toolUseId: string, rawName: string): void {
    if (this.compacted && rawName && !/^(?:mcp__cosyee__)?(?:record_decision|request_compaction)$/.test(rawName)) {
      this.resumedAfterCompact = true;
    }
    if (rawName) this.inFlightTools.set(toolUseId, rawName);
    this.toolStart(toolUseId);
  }

  toolUseEnd(toolUseId: string): void {
    this.inFlightTools.delete(toolUseId);
    this.toolEnd(toolUseId);
  }

  toolStart(id: string): void {
    this.activeToolUses.add(id);
    this.syncPhase();
  }

  toolEnd(id: string): void {
    this.inFlightTools.delete(id);
    if (!this.activeToolUses.delete(id)) return;
    if (this.activeToolUses.size || this.prompts.length) this.syncPhase();
    else this.setPhase('tool-boundary');
  }

  generating(): void {
    if (!this.prompts.length && !this.activeToolUses.size && this.status !== 'idle') this.setPhase('generating');
  }

  /** 只替换已知的独立委派，不覆盖其它后台计数，也不让它们借用压缩豁免。 */
  protected syncIndependentJobs(count: number): void {
    const delta = count - this.independentJobs;
    this.independentJobs = count;
    this.updateBackground(this.delegates + delta, this.awaited + delta, this.persistent);
  }

  setBackground(delegates: number, awaited = 0, persistent = 0): void {
    this.independentJobs = 0;
    this.updateBackground(delegates, awaited, persistent);
  }

  private updateBackground(delegates: number, awaited: number, persistent: number): void {
    const hadTasks = this.awaited + this.persistent;
    const prevAwaited = this.awaited;
    const prevPersistent = this.persistent;
    this.delegates = delegates;
    this.awaited = awaited;
    this.persistent = persistent;
    if (prevAwaited !== awaited) this.hooks.onBackgroundTasks?.(awaited);
    if (prevPersistent !== persistent) this.hooks.onPersistentTasks?.(persistent);
    if (hadTasks && !awaited && !persistent) this.hooks.onTasksEmpty?.();
    if (this.limbo) this.resume();
  }

  waitingDetail(includeActive = false): WaitingDetail | null {
    if (!this.limbo && !includeActive) return null;
    const queued = this.queue.filter(q => !q.held).length + this.injected.size;
    return { delegates: this.delegates, awaited: this.awaited, queued };
  }

  private emitWaiting(): void {
    const w = this.waitingDetail();
    const json = JSON.stringify(w);
    if (json === this.lastWaitingJson) return;
    this.lastWaitingJson = json;
    this.hooks.onWaiting?.(w);
  }

  /** 仅允许 Manager 在轮末用 reclaimStdinQueued 收回的消息留队。 */
  protected canPauseForCompact(): boolean {
    return this.alive && this.status === 'running' && !this.limbo && !this.interrupted &&
      !this.draining && !this.holdingForRestart && !this.compressionTurn && (!this.compacted || this.resumedAfterCompact) && !this.compactRequested &&
      !this.activeToolUses.size && !this.prompts.length && !this.injected.size &&
      this.awaited === this.independentJobs && this.delegates === this.independentJobs && !this.persistent &&
      this.queue.every(q => !q.held && this.pending.has(q.id) && !this.pending.get(q.id)?.origin);
  }

  /** agy 在最后一个 prompt 和工具都结束后、pi 在 agent_end 时显式调用。 */
  turnEnd(stopped?: RunnerStopInfo, pausedForCompact = false): void {
    if (!this.alive || this.limbo || this.status === 'idle') return;
    this.stopped = this.interrupted ? undefined : stopped;
    if (pausedForCompact && !stopped && this.canPauseForCompact()) return this.finishTurn(undefined, true);
    this.limbo = true;
    this.resume();
  }

  settleWaiting(): void {
    if (this.limbo) this.resume();
  }

  private resume(): void {
    if (this.stopped) {
      this.reclaimStdinQueued();
      return this.finishTurn();
    }
    if ((this.draining && !(this._drainReason === 'account' && this.awaited)) ||
        (this.interrupted && !this.urgent)) return this.finishTurn();
    const detail = this.waitingDetail();
    if (!detail) return;
    const pendingRequest = this.compactRequested && !(this.compacted && this.resumedAfterCompact);
    const waitTasks = (detail.awaited || detail.delegates) && !pendingRequest &&
      !this.compressionTurn && !this.init.compactWaiting?.();
    if (detail.queued || waitTasks || (this.draining && this._drainReason === 'account' && detail.awaited)) {
      this.emitWaiting();
      if (detail.queued && !this.draining) {
        if (this.compressionTurn && this.compacted) {
          this.compactSettled();
          this.hooks.onCompactSettled?.();
          // 投递暂存消息可能同步重入 resume，已经开始下一轮就不再派发。
          if (!this.limbo) return;
        }
        this.dispatch(false);
      }
      return;
    }
    this.finishTurn();
  }

  private finishTurn(exitError?: string, pausedForCompact = false): void {
    if (this._status === 'idle') return;
    const stopped = this.stopped;
    const info: TurnEndInfo = {
      ok: !this.closed && !stopped && !this.interrupted,
      ...(stopped?.reason && { failureReason: stopped.reason }),
      interrupted: this.interrupted,
      ...(pausedForCompact && { pausedForCompact: true }),
      compactedInTurn: this.compacted,
      resumedAfterCompact: this.resumedAfterCompact,
      compactRequestedInTurn: this.compactRequested,
      drainStopped: this._drainStoppedInTurn,
    };
    this.limbo = false;
    this.interrupted = false;
    this.urgent = undefined;
    for (const entry of this.injected.values()) {
      if (entry.nextTurn) this.addPendingNote(entry.text);
    }
    this.injected.clear();
    this.emitWaiting();
    this.buffer = [];
    this.activeToolUses.clear();
    this.inFlightTools.clear();
    this._phase = null;
    this._phaseToolUseId = undefined;
    // S6：工具已返回的卡仍可确认，保留计时器、持久化记录与回应通道。
    this.queueStore?.removeWhere(this.sessionId, m => m.state === 'started');
    if (this.closed && !this.stopping) this.setStatus('exited', exitError);
    else this.setStatus('idle');
    this.hooks.onTurnEnd(info);
    if (this.stopping) return;
    if (stopped && (this.closed || this.status === 'idle')) this.hooks.onStopped?.(stopped);
    else if (!this.closed && !stopped) this.hooks.onTurnOk?.();
  }

  private setPhase(phase: InflightPhase, toolUseId?: string): void {
    const tid = phase === 'tool-running' && toolUseId ? toolUseId : undefined;
    if (this._phase === phase && this._phaseToolUseId === tid) return;
    this._phase = phase;
    this._phaseToolUseId = tid;
    this.hooks.onPhase?.(phase, tid);
    if (phase !== 'tool-running') this.stopAtHandoffBoundary();
  }

  private syncPhase(): void {
    if (this.closed) return;
    if (this.prompts.length > 0) {
      this.setPhase('waiting-user');
      return;
    }
    if (this.activeToolUses.size > 0) {
      let lastId: string | undefined;
      for (const id of this.activeToolUses) lastId = id;
      this.setPhase('tool-running', lastId);
      return;
    }
    if (this._phase !== 'tool-boundary') {
      this.setPhase('generating');
    }
  }

  private setStatus(s: RunStatus, error?: string): void {
    if (this._status === s && !error) return;
    this._status = s;
    this.hooks.onStatus(s, error);
    if (s === 'running') this.stopAtHandoffBoundary();
  }
}
