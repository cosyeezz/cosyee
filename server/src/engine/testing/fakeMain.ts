import { randomUUID } from 'node:crypto';
import { AUTO_CONTINUE_TEXT, type CompressionProgress, isMainEngineId, type PendingPrompt, type EngineQueueItem, type SessionConfig, type WaitingDetail } from '@cosyee/shared';
import type { DrainReason, RunnerStopInfo, TurnEndInfo } from '../../claude/runnerTypes.js';
import type { SessionMailbox } from '../../session/mailbox.js';
import type { MainBinding } from '../host/localTypes.js';
import type { InflightPhase } from '../../state.js';
import type { ApplicationContext, DualApplication } from '../host/application.js';
import type { V2MainEngine } from '../host/mainEngine.js';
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
  private parked = false;
  private handoffHead?: string;
  /** /compact 是引擎控制指令，不是可撤回的普通用户输入。 */
  pendingManualCompact?: { id: string; text: string; config: SessionConfig };
  closing = false;
  prompts: PendingPrompt[] = [];
  events: unknown[] = [];
  detail: WaitingDetail | null = null;
  progress: CompressionProgress = { phase: 'compact', origin: 'native', startedAt: 1 };
  private readonly closed: Promise<void>;
  private close!: () => void;

  private endTurn?: (ok: boolean) => void;

  constructor(readonly context: ApplicationContext, private readonly mailbox: SessionMailbox) {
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

  get available() {
    return !this.closing && !this.exited && !this.draining && !this.holdingForRestart && this.status === 'idle';
  }

  /** 仅记录引擎实际收到的输入。信箱负责排队和重试。 */
  send(...[text, config, id = randomUUID(), mode, origin, source, auto = false]: SendArgs) {
    if (origin === 'compact-request' && this.status !== 'idle') {
      if (this.pendingManualCompact) throw new Error('已有压缩进行中');
      this.pendingManualCompact = { id, text, config };
      return;
    }
    this.config = { ...config };
    // 整理指令由 Manager 在安全点登记为专属系统头，不放行暂扣的普通输入。
    if (!this.available && !(this.handoffHead === id && this.status === 'idle' && !this.closing && !this.exited && !this.holdingForRestart)) {
      throw new Error('引擎当前不能开轮');
    }
    this.handoffHead = undefined;
    this.alive = true;
    this.sends.push({ text, config, id, mode, origin, source, auto });
    this.begin(id, text, source);
  }

  /** 信箱预留后才进入，真实开轮记录负责消费 opening 和维护 inflight。 */
  openInput(store: DualApplication['local']['store'], messageId: string) {
    const turn = { turnId: randomUUID(), startedBy: 'message' as const, startedAt: Date.now(), messageIds: [messageId] };
    store.start(this.sessionId, turn);
    this.endTurn = ok => store.end(this.sessionId, turn, { outcome: ok ? 'ok' : 'interrupted' }, Date.now());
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
    if (status === 'idle') {
      this.endTurn?.(false);
      this.endTurn = undefined;
      this.phase = null;
      this.phaseToolUseId = undefined;
    }
    this.hooks.onStatus(status, error);
    if (status === 'idle') this.wake();
  }

  private wake() {
    if (!this.available) return;
    const compact = this.pendingManualCompact;
    if (compact && !this.mailbox.holdReasons(this.sessionId).length && this.context.compactAllowed?.()) {
      this.pendingManualCompact = undefined;
      this.send(compact.text, compact.config, compact.id, 'next', 'compact-request');
    } else this.mailbox.wakeHead(this.sessionId);
  }

  /** 结束当前轮。顺序与真实实现一致：停止原因、回合结束、回到空闲 */
  finish(info: Partial<TurnEndInfo> = {}, stopped?: RunnerStopInfo) {
    const end: TurnEndInfo = { ok: true, interrupted: false, compactedInTurn: false, compactRequestedInTurn: false, ...info };
    this.endTurn?.(end.ok && !end.interrupted && !end.drainStopped);
    this.endTurn = undefined;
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
    this.closing = true;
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
    this.calls.push('sendNow:' + id);
    return this.mailbox.sendNow(this.sessionId, id);
  }
  async cancelQueued(id: string) {
    const result = await this.mailbox.cancel(this.sessionId, id);
    if (result.ok) this.context.onDelivery(id);
    return result;
  }

  queueItems() { return this.mailbox.queue(this.sessionId); }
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
    if (enabled === this.holdingForRestart) return;
    this.holdingForRestart = enabled;
    if (enabled) this.mailbox.applyHoldSync(this.sessionId, 'restart');
    else if (this.drainReason !== 'restart') this.mailbox.releaseSync(this.sessionId, 'restart');
  }
  setDraining(enabled: boolean, reason?: DrainReason) {
    const previous = this.drainReason;
    this.draining = enabled;
    this.drainReason = enabled ? reason ?? 'restart' : undefined;
    const hold = (r: DrainReason) => r === 'account' ? 'switch' : r;
    if (this.drainReason) this.mailbox.applyHoldSync(this.sessionId, hold(this.drainReason));
    if (previous && previous !== this.drainReason && !(previous === 'restart' && this.holdingForRestart)
      && !(previous === 'handoff' && this.parked)) this.mailbox.releaseSync(this.sessionId, hold(previous));
    if (this.drainReason === 'handoff') void this.holdForHandoff();
  }
  /** 放行暂扣的消息 */
  clearHeldForRestart(scope?: 'handoff') {
    const parked = this.parked;
    this.parked = false;
    this.handoffHead = undefined;
    if (scope === 'handoff') return;
    if (parked && this.drainReason !== 'handoff') this.mailbox.releaseSync(this.sessionId, 'handoff');
    if (!this.holdingForRestart && !this.draining) this.mailbox.releaseSync(this.sessionId, 'restart');
    this.wake();
  }
  async resumeQueue(allowed: () => boolean) {
    this.calls.push('resumeQueue');
    if (allowed()) await this.mailbox.pump(this.sessionId);
  }
  async resumeInterrupted(turnId: string, text: string, allowed: () => boolean) {
    this.calls.push('resumeInterrupted:' + turnId);
    if (allowed()) this.begin(randomUUID(), text || AUTO_CONTINUE_TEXT);
  }
  async retryHead(text: string, config: SessionConfig, ready: () => boolean) {
    if (this.exited || this.holdingForRestart || this.draining || this.status !== 'idle' || !ready()) return false;
    this.send(text, config, randomUUID(), 'next', undefined, 'system');
    return true;
  }
  async settleUnknown() { return true; }
  /** 推进压缩进度 */
  compress(phase: CompressionProgress['phase'], error?: string) {
    this.progress = { ...this.progress, phase, ...(error && { error }) };
    this.context.onCompression?.(this.progress);
    if (phase === 'done' || phase === 'failed') this.mailbox.finishCompact(this.sessionId);
  }
  async startQuotaCompact() {
    this.calls.push('startQuotaCompact');
    this.alive = true;
    this.mailbox.applyHoldSync(this.sessionId, 'compact');
    this.progress = { ...this.progress, origin: 'quota' };
    this.run('running');
    this.compress('compact');
  }
  async holdForHandoff(messageId?: string) {
    this.handoffHead = messageId;
    this.calls.push('holdForHandoff');
    if (this.prompts.length) this.setPrompts([]);
    this.parked = true;
    this.mailbox.applyHoldSync(this.sessionId, 'handoff');
  }
  requestCompaction(focus: string) { this.calls.push('requestCompaction:' + focus); return undefined; }
  compactContext() { return null; }
  toolGate() { return null; }
  toolBatch() { return null; }
  readonly intent = (() => Promise.reject(new Error('未提供确认卡'))) as unknown as V2MainEngine['intent'];
  readonly compactChoice = (() => Promise.reject(new Error('未提供压缩卡'))) as unknown as V2MainEngine['compactChoice'];
  cancelIntent() { return false; }

  markInputsChanged() { this.calls.push('markInputsChanged'); }
  canReset() { return this.alive && this.status === 'idle' && !this.mailbox.hasOutstanding(this.sessionId) && !this.prompts.length && !this.detail; }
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
    queueMicrotask(() => { if (runner.status === 'running') runner.finish(); });
  };
}

/** 换号用例给真实运行库提供与 Manager 相同的可用账号，目录仅取测试夹具。 */
export function fakeMainAccounts(ids: ReadonlySet<string>, dir: string) {
  return {
    listAsync: async () => ({ login: null, list: [...ids].map(id => ({ id, label: id, name: null, plan: null, loggedIn: true,
      disabled: false, isDefault: id === 'default', active: id === 'default' })) }),
    dirFor: (id: string) => !ids.has(id) ? undefined : id === 'default' ? null : dir,
    activeId: () => 'default', subagentClaudeId: () => 'default', sessionAccountState: () => ({ id: 'default', missing: false }),
    resolveApi: () => null,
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
  const owner = (id: string) => {
    for (let i = runners.length - 1; i >= 0; i--) {
      const runner = runners[i]!;
      if (runner.sessionId === id && !runner.exited) return runner;
    }
  };
  // Manager 已登记宿主，复用其匹配、建会话、错误通知和启动分流；仅替换引擎投递端口。
  dual.whenReady(({ store, mailbox }) => {
    const prepared = new WeakMap<EngineQueueItem, { runner: FakeMain; target: MainBinding; epoch: ReturnType<typeof store.bindingEpoch> }>();
    const matches = (r: FakeMain, target: MainBinding) => r.engine === target.engine && r.accountId === target.accountId
      && r.cwd === target.cwd && dual['host']?.matches(r.sessionId, target);
    mailbox['delivery'].prepare = async (id, item) => {
      const host = dual['host'];
      const old = owner(id);
      const epoch = store.bindingEpoch(id);
      if (old?.closing) await old.whenClosed();
      if (epoch !== store.bindingEpoch(id)) return { status: 'deferred', holdReason: 'binding' };
      if (!store.inputState(id, item.messageId).item) return { status: 'busy' };
      const row = store.get(id);
      const opening = store.opening(id);
      let target: MainBinding | undefined = opening;
      if (row) {
        const { type, accountId, machine } = row.account;
        if (row.kind !== 'chat' || row.ephemeral || machine !== 'local' || !isMainEngineId(type)) {
          return { status: 'deferred', holdReason: 'binding' };
        }
        target = { engine: type, accountId, cwd: row.cwd, machine, isNew: opening?.isNew ?? false };
      }
      if (!host || !target || !host.matches(id, target)) return { status: 'deferred', holdReason: 'binding', error: '会话账号或目录已变更' };
      const config = item.meta?.config as SessionConfig | undefined;
      const runner = owner(id) ?? host.create(id, target, config);
      if (!(runner instanceof FakeMain) || !matches(runner, target)) return { status: 'deferred', holdReason: 'binding' };
      if (!runner.available) return { status: 'busy' };
      try {
        if (!runner.alive) {
          runner.start();
          runner.run('starting');
          runner.run('idle');
        }
        if (!row) store.save({ sessionId: id, account: { machine: 'local', type: runner.engine, accountId: runner.accountId },
          cwd: runner.cwd, model: runner.config.model, kind: 'chat', createdAt: Date.now(), lastActiveAt: Date.now(), revision: 0 });
      } catch (cause) {
        runner.shutdown();
        throw cause;
      }
      prepared.set(item, { runner, target, epoch: store.bindingEpoch(id) });
      return { status: 'ready', reservation: { kind: 'prompt' } };
    };
    mailbox['delivery'].deliver = async (id, item) => {
      const entry = prepared.get(item);
      prepared.delete(item);
      if (!entry || entry.runner !== owner(id) || entry.epoch !== store.bindingEpoch(id) || !matches(entry.runner, entry.target)) {
        return { status: 'deferred', holdReason: 'binding' };
      }
      const { runner } = entry;
      if (!runner.available) return { status: 'deferred', error: '引擎当前不能开轮' };
      const text = item.content.map(p => p.type === 'text' ? p.text : p.path).join('');
      runner.openInput(store, item.messageId);
      runner.send(text, (item.meta?.config as SessionConfig | undefined) ?? runner.config, item.messageId,
        item.mode === 'steer' ? 'next' : 'later', item.meta?.origin as SendArgs[4], item.source as SendArgs[5], item.meta?.auto === true);
      return { status: 'confirmed' };
    };
  });
  dual.create = context => {
    const runner = new FakeMain(context, dual.local.mailbox);
    prepare?.(runner);
    runners.push(runner);
    return runner;
  };
  dual.hasOwner = id => !!owner(id);
  return { dual, runners, last: id => {
    const found = runners.filter(runner => !id || runner.sessionId === id).at(-1);
    if (!found) throw new Error('还没有建主会话');
    return found;
  } };
}
