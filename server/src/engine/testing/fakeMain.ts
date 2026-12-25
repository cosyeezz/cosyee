import { randomUUID } from 'node:crypto';
import { AUTO_CONTINUE_TEXT, type CompressionProgress, type PendingPrompt, type QueueItem, type SessionConfig, type WaitingDetail } from '@cosyee/shared';
import type { DrainReason, RunnerStopInfo, TurnEndInfo } from '../../claude/runnerTypes.js';
import type { InflightPhase } from '../../state.js';
import type { ApplicationContext, DualApplication } from '../host/application.js';
import type { StagedSend, V2MainEngine } from '../host/mainEngine.js';
import { mainCaps, type MainEngine } from '../types.js';
import { testDual } from './testDual.js';

type SendArgs = Parameters<MainEngine['send']>;

/** 只验证 Manager 的用例用的主会话：不开进程、不开会话，状态由用例推进，回调与真实实现同名同义。 */
export class FakeMain implements V2MainEngine {
  readonly engine; readonly accountId; readonly sessionId; readonly cwd; readonly caps;
  readonly init;
  readonly hooks;
  config: SessionConfig;
  status: V2MainEngine['status'] = 'idle';
  phase: InflightPhase | null = null;
  phaseToolUseId: string | undefined;
  alive = false;
  exited = false;
  pid: number | undefined;
  holdingForRestart = false;
  awaitingBackground = false;
  draining = false;
  drainReason: DrainReason | undefined;
  autoTurn = false;
  resetPending = false;
  compactedAt = 0;
  liveChangedAt = 0;
  profileId: string | null = null;
  readonly startPeerPrompt: string | null;
  liveDisabled: string[] = [];
  /** shutdown 后等用例调用 exit 才算退出 */
  holdExit = false;
  /** start 时抛出 */
  failStart: Error | undefined;

  readonly sends: { text: string; config: SessionConfig; id: string; mode: SendArgs[3]; origin: SendArgs[4]; source: SendArgs[5]; auto: boolean }[] = [];
  readonly injected: { text: string; id?: string }[] = [];
  readonly notes: string[] = [];
  readonly calls: string[] = [];
  readonly requests: { subtype: string; extra?: unknown }[] = [];
  /** 控制请求的回答，按 subtype 覆盖 */
  readonly answers: Record<string, (extra?: Record<string, unknown>) => unknown> = {};
  queue: QueueItem[] = [];
  prompts: PendingPrompt[] = [];
  events: unknown[] = [];
  detail: WaitingDetail | null = null;
  progress: CompressionProgress = { phase: 'compact', origin: 'native', startedAt: 1 };
  private readonly closed: Promise<void>;
  private close!: () => void;

  constructor(readonly context: ApplicationContext) {
    const { init } = context;
    this.init = init;
    this.hooks = init.hooks;
    this.engine = context.engine;
    this.accountId = context.accountId;
    this.sessionId = init.sessionId;
    this.cwd = init.cwd;
    this.config = { ...init.config };
    this.caps = mainCaps(context.engine);
    this.startPeerPrompt = init.peerPrompt?.() ?? '';
    this.closed = new Promise(done => { this.close = done; });
  }

  start() {
    this.calls.push('start');
    if (this.failStart) throw this.failStart;
    this.alive = true;
    this.pid = process.pid;
  }

  /** 空闲时立即开轮，运行中或暂扣时排队 */
  send(...[text, config, id = randomUUID(), mode, origin, source, auto = false]: SendArgs) {
    this.config = { ...config };
    if (!this.exited && !this.holdingForRestart) this.alive = true; // 发送即拉起
    this.sends.push({ text, config, id, mode, origin, source, auto });
    if (this.status !== 'idle' || this.holdingForRestart || this.draining) {
      this.queue.push({ id, text, mode: mode === 'next' ? 'next' : 'later', at: Date.now(), ...(this.holdingForRestart ? { held: 'restart' as const } : {}) });
      this.hooks.onQueue?.(this.queueItems());
      return;
    }
    this.begin(id, text, source);
  }

  /** 开一轮 */
  begin(id: string = randomUUID(), text = '', source?: SendArgs[5]) {
    this.run('running');
    this.emit({ type: 'cosyee_user', id, text, ...(source ? { source } : {}) });
    this.context.onDelivery(id);
    this.toPhase('generating');
  }

  emit(event: unknown) { this.events.push(event); this.hooks.onEvent(event); }

  toPhase(phase: InflightPhase, toolUseId?: string) {
    this.phase = phase;
    this.phaseToolUseId = toolUseId;
    this.hooks.onPhase?.(phase, toolUseId);
  }

  run(status: V2MainEngine['status'], error?: string) {
    if (this.status === status && !error) return;
    this.status = status;
    if (status === 'idle') { this.phase = null; this.phaseToolUseId = undefined; }
    this.hooks.onStatus(status, error);
  }

  /** 结束当前轮。顺序与真实实现一致：停止原因、回合结束、回到空闲 */
  finish(info: Partial<TurnEndInfo> = {}, stopped?: RunnerStopInfo) {
    const end: TurnEndInfo = { ok: true, interrupted: false, compactedInTurn: false, compactRequestedInTurn: false, ...info };
    if (stopped) this.hooks.onStopped?.(stopped);
    if (end.ok) this.hooks.onTurnOk?.();
    this.hooks.onTurnEnd(end);
    this.run('idle');
  }

  /** 进程退出 */
  exit() {
    if (this.exited) return;
    this.alive = false;
    this.exited = true;
    try {
      if (this.status !== 'idle') this.run('idle');
    } finally {
      try { this.hooks.onExit(); } finally { this.close(); }
    }
  }

  shutdown() {
    this.calls.push('shutdown');
    this.alive = false;
    if (!this.holdExit) this.exit();
  }
  killSync() { this.calls.push('killSync'); }
  kill() { this.calls.push('kill'); }
  whenClosed() { return this.closed; }

  inject(text: string, _config: SessionConfig, id?: string) { this.injected.push({ text, id }); }
  pushExternal(event: Record<string, unknown>) { this.emit(event); }
  interrupt() {
    this.calls.push('interrupt');
    if (this.status !== 'idle') this.finish({ ok: false, interrupted: true });
  }
  suspendTurn() { this.calls.push('suspendTurn'); if (this.status !== 'idle') this.finish({ ok: false, interrupted: true }); }
  dropTurn() { this.calls.push('dropTurn'); }
  async rewind(targetId: string): Promise<Record<string, unknown>> { this.calls.push('rewind:' + targetId); return { canRewind: true }; }
  async sendNow(id: string) {
    const ok = this.queue.some(item => item.id === id);
    this.calls.push('sendNow:' + id);
    return { ok };
  }
  async cancelQueued(id: string) {
    const item = this.queue.find(item => item.id === id);
    if (!item) return { ok: false };
    this.queue = this.queue.filter(other => other !== item);
    this.context.onDelivery(id);
    this.hooks.onQueue?.(this.queueItems());
    return { ok: true, text: item.text };
  }

  queueItems() { return [...this.queue]; }
  promptItems() { return [...this.prompts]; }
  setPrompts(items: PendingPrompt[]) { this.prompts = items; this.hooks.onPrompts?.(items); }
  reply(id: string) {
    if (!this.prompts.some(item => item.id === id)) return false;
    this.setPrompts(this.prompts.filter(item => item.id !== id));
    return true;
  }
  holdPrompt() { return true; }
  retimePrompt() { return true; }
  addPendingNote(note: string) { this.notes.push(note); }

  setHoldForRestart(enabled: boolean) {
    this.holdingForRestart = enabled;
    this.hold(enabled);
    if (!enabled) this.next();
  }
  setDraining(enabled: boolean, reason?: DrainReason) {
    this.draining = enabled;
    this.drainReason = enabled ? reason : undefined;
    if (this.drainReason === 'handoff') void this.holdForHandoff();
  }
  /** 放行暂扣的消息 */
  clearHeldForRestart() {
    if (this.holdingForRestart || this.draining) return;
    this.hold(false);
    queueMicrotask(() => this.next()); // 当前轮可能正在收尾
  }
  private hold(enabled: boolean) {
    if (!this.queue.length) return;
    this.queue = this.queue.map(({ held: _held, ...item }) => enabled ? { ...item, held: 'restart' as const } : item);
    this.hooks.onQueue?.(this.queueItems());
  }
  async resumeQueue(allowed: () => boolean) { this.calls.push('resumeQueue'); if (allowed()) this.next(); }
  /** 空闲时放行下一条排队消息 */
  next() {
    const item = this.queue.find(item => !item.held);
    if (!item || this.status !== 'idle' || !this.alive) return;
    this.queue = this.queue.filter(other => other !== item);
    this.hooks.onQueue?.(this.queueItems());
    this.begin(item.id, item.text);
  }
  resumeStaged(send: StagedSend) { this.calls.push('resumeStaged'); this.send(...send.args); }
  async resumeInterrupted(turnId: string, text: string, allowed: () => boolean) {
    this.calls.push('resumeInterrupted:' + turnId);
    if (allowed()) this.begin(randomUUID(), text || AUTO_CONTINUE_TEXT);
  }
  async settleUnknown() { return true; }
  /** 推进压缩进度 */
  compress(phase: CompressionProgress['phase'], error?: string) {
    this.progress = { ...this.progress, phase, ...(error && { error }) };
    this.context.onCompression?.(this.progress);
  }
  async startQuotaCompact() {
    this.calls.push('startQuotaCompact');
    this.alive = true;
    this.progress = { ...this.progress, origin: 'quota' };
    this.run('running');
    this.compress('compact');
  }
  async holdForHandoff() {
    this.calls.push('holdForHandoff');
    if (this.prompts.length) this.setPrompts([]);
    this.hold(true);
  }
  requestCompaction(focus: string) { this.calls.push('requestCompaction:' + focus); return undefined; }
  compactContext() { return null; }
  toolGate() { return null; }
  toolBatch() { return null; }
  readonly intent = (() => Promise.reject(new Error('未提供确认卡'))) as unknown as V2MainEngine['intent'];
  readonly compactChoice = (() => Promise.reject(new Error('未提供压缩卡'))) as unknown as V2MainEngine['compactChoice'];
  cancelIntent() { return false; }

  markInputsChanged() { this.calls.push('markInputsChanged'); }
  canReset() { return this.alive && this.status === 'idle' && !this.queue.length && !this.prompts.length && !this.detail; }
  setConfig(config: SessionConfig) { this.config = { ...config }; }
  async liveApply(deny: string[], profileId: string) { this.liveDisabled = deny; this.profileId = profileId; }

  snapshot() { return { status: this.status, events: [...this.events] }; }
  waitingDetail() { return this.detail; }
  setWaiting(detail: WaitingDetail | null) {
    this.detail = detail;
    this.awaitingBackground = !!detail;
    this.hooks.onWaiting?.(detail);
  }
  settleWaiting() { this.calls.push('settleWaiting'); }
  async request(subtype: string, extra?: Record<string, unknown>) {
    this.requests.push({ subtype, extra });
    const answer = this.answers[subtype]?.(extra);
    if (answer instanceof Error) throw answer;
    return (answer ?? {}) as Record<string, unknown>;
  }
}

/** 每轮开始后自动正常结束，并放行下一条排队消息。用作 fakeMainHost 的 prepare */
export function autoFinish(runner: FakeMain) {
  const begin = runner.begin.bind(runner);
  runner.begin = (...args) => {
    begin(...args);
    queueMicrotask(() => { if (runner.status === 'running') { runner.finish(); runner.next(); } });
  };
}

export interface FakeMainHost {
  dual: DualApplication;
  /** 建过的主会话，按先后 */
  runners: FakeMain[];
  /** 最近一次建的主会话 */
  last(id?: string): FakeMain;
}

/** 队列、运行记录用真实的引擎库，只替换主会话。prepare 可在构造后、启动前改写它。 */
export function fakeMainHost(options: Parameters<typeof testDual>[0] & { prepare?(runner: FakeMain): void } = {}): FakeMainHost {
  const { prepare, ...rest } = options;
  const dual = testDual(rest);
  const runners: FakeMain[] = [];
  const open = (id: string) => runners.some(runner => runner.sessionId === id && !runner.exited);
  dual.create = context => {
    const runner = new FakeMain(context);
    prepare?.(runner);
    runners.push(runner);
    return runner;
  };
  dual.hasOwner = open;
  return { dual, runners, last: id => {
    const found = runners.filter(runner => !id || runner.sessionId === id).at(-1);
    if (!found) throw new Error('还没有建主会话');
    return found;
  } };
}
