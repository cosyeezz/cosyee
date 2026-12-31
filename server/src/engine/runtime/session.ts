import { storageFor } from '../adapters/declarations.js';
import { randomUUID } from 'node:crypto';
import { cancelRequest } from '../../observability/host.js';
import { isDeepStrictEqual } from 'node:util';
import { agentToolInScope, effectivePolicy, toolAllowed, toolCategory } from '../resources/tools.js';
import { setupIssueOf } from '@cosyee/shared';
import type {
  AccountRef, ConfigureSession, EgressInfo, EngineContextUsage, EngineEvent, EngineEventMap, EngineMessage, EngineQueueItem, EngineReply,
  EngineSessionInfo, EventCursor, HistoryPage, HistoryQuery, SendResult,
} from '@cosyee/shared';
import {
  EngineFault, fault, isNotSent, type DriverEvent, type DriverMessage, type DriverSession, type EngineSession, type PathMap, type PlacementTarget,
  type ResolvedResources, type SessionParent,
} from '../contract.js';
import { resolvedTools } from '../contract.js';
import { OutputCursor } from './outputCursor.js';
import { hubAttempt, restrictHub, type HubRunner } from './hubAttempt.js';
import { mainCalls, retireCalls, type BoundStart } from '../shared/mainCalls.js';
import { bindPiReminder } from '../shared/piReminder.js';
import type { SessionSpec } from '../spec.js';
import { AGENT_HOST_TOOL_NAMES, bindAgentTools } from '../shared/agentToolNames.js';
import { formatCardReply } from '../shared/questionReply.js';
import { accountKey, asFault, resolveResources, supported, userFrame } from './common.js';
import { CompactionWatchdog } from './compactionWatchdog.js';
import type { EnginePort } from './deliveryLane.js';
import { configure, invoke, settleRewind } from './operations.js';
import { SessionEvents } from './events.js';
import { StartAttempt } from './startAttempt.js';
import { ReceiptTraces, historyReceipt, validTraceId, policyAssembly, type PolicyAssembly, type ReceiptAttempt } from '../../promptEngineering/receiptTrace.js';
import { bindingDigest, retryReceipt, type DeliveryChoice, type DeliveryClaim, type DeliveryOrigin } from './deliveryReceipts.js';
import type { LocalEngine } from './engine.js';
import type { RecordData } from './store.js';
import { DamagedRecord } from '../shared/persisted.js';

export { COMPACT_TIMEOUT_MS } from './compactionWatchdog.js';

function nativeUserId(entry: unknown) {
  if (!entry || typeof entry !== 'object') return undefined;
  const e = entry as { type?: unknown; uuid?: unknown; attachment?: { source_uuid?: unknown } };
  const source = e.attachment?.source_uuid;
  if (typeof source === 'string') return source;
  return e.type === 'user' && typeof e.uuid === 'string' ? e.uuid : undefined;
}

const REQUEST_SAVE_ERROR = '待答状态保存失败，请修复存储后再继续。';

// 明确拒收只透传设置提示需要的字段，不把驱动原始异常带出运行层。
function deferredDelivery(error: unknown) {
  const setup = setupIssueOf(error);
  return { status: 'deferred' as const, error: asFault(error).message, ...(setup && { cause: { detail: { setup } } }) };
}

// prompt 在受理前拒绝可重试；传输中断、超时或缺少回执并不证明驱动拒收。
function rejectedBeforeReceipt(error: unknown) {
  if (!(error instanceof Error)) return false;
  const code = error instanceof EngineFault ? error.code : (error as NodeJS.ErrnoException).code;
  if (code && ['TRANSPORT_LOST', 'TIMEOUT', 'ENGINE_UNAVAILABLE', 'SESSION_CLOSED', 'CANCELLED',
    'ETIMEDOUT', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ABORT_ERR'].includes(code)) return false;
  return !/timeout|timed out|abort|disconnect|transport lost|connection lost|socket hang up|closed|exited|no receipt|超时|失联|断开|断线|退出|未确认|未收到回执/i
    .test(`${error.name} ${error.message}`);
}

interface Delivery {
  trace?: ReceiptAttempt;
  turnId: string; item: EngineQueueItem; queued: boolean; accepted: boolean; batch?: EngineQueueItem[];
  claim?: DeliveryClaim;
  interrupted?: string;
  hubCancelled?: boolean;
  reported?: boolean;
  replyTo?: string;
  replacements?: EngineEventMap['request'][];
}

interface Startup {
  attempt: StartAttempt;
  startingRecovery?: boolean;
  retry?: boolean;
  cleanupError?: ReturnType<typeof asFault>;
  releasing?: Promise<void>;
}

export class Session implements EngineSession {
  readonly sessionId: string;
  readonly machine: string;
  readonly registry;
  readonly stream: SessionEvents;
  live?: DriverSession;
  activeResources?: ResolvedResources;
  private agentVersion?: string;
  get agentRegistrationVersion() { return this.agentVersion; }
  bindAgentResources(resources: ResolvedResources, fresh = false, version = randomUUID()): ResolvedResources {
    if (fresh) this.agentVersion = version;
    if (!this.agentVersion || !resources.cosyeeTools.some(t => AGENT_HOST_TOOL_NAMES.some(name => name === t.name))) return resources;
    const expected = bindAgentTools(this.spec.account.type, resources.cosyeeTools, this.agentVersion);
    const agentBinding = resources.agentBinding;
    if (!agentBinding || agentBinding.version !== expected.version || agentBinding.entries.length !== expected.entries.length ||
        expected.entries.some(({ logical, actual, available }, index) => {
          const entry = agentBinding.entries[index];
          return !entry || entry.logical !== logical || entry.actual !== actual || entry.available !== available;
        })) throw fault('CONFLICT', '委派工具登记与本次绑定不一致');
    const cosyeeTools = resources.cosyeeTools.filter(t => !agentBinding.entries.some(e => !e.available && e.logical === t.name));
    return { ...resources, cosyeeTools, agentBinding };
  }
  acceptsAgentCall(call: import('../contract.js').CosyeeToolCall) {
    if (!AGENT_HOST_TOOL_NAMES.some(name => name === call.name)) return true;
    const binding = this.activeResources?.agentBinding;
    const proof = call.agentRegistration;
    return !!binding && !!proof && !call.subagent && !!call.turnId && this.current.turn?.turnId === call.turnId &&
      this.interruptedTurn !== call.turnId && !this.staleRecovery &&
      binding.version === this.agentVersion && proof.version === binding.version &&
      binding.entries.some(e => e.available && e.logical === call.name && e.actual === proof.actual) &&
      !!this.live && !this.invalid && !this.stopping && !this.pendingStops && this.registry.isCurrent(this);
  }
  tools = new Set<string>();
  paths?: PathMap;
  private target?: PlacementTarget;
  restart = false;
  /** 启动读过设置之后设置又变了，接管后按 restart 处理 */
  launchStale = false;
  private invalid = false;
  private chain = Promise.resolve();
  private generation = 0;
  private capabilityEpoch?: string;

  acceptsCapability(epoch: unknown, turn: unknown) {
    return typeof epoch === 'string' && epoch === this.capabilityEpoch && typeof turn === 'string'
      && this.current.turn?.turnId === turn && this.interruptedTurn !== turn && !!this.live
      && !this.invalid && !this.stopping && !this.pendingStops && !this.staleRecovery && this.registry.isCurrent(this);
  }
  async authorizeCapability(payload: unknown) {
    if (!payload || typeof payload !== 'object') return false;
    const {epoch, turnId, source, name, alias} = payload as Record<string, unknown>;
    if (!this.acceptsCapability(epoch,turnId) || typeof source !== 'string' || typeof name !== 'string' ||
        typeof alias !== 'string' || !name || !alias || !agentToolInScope(this.spec,name)) return false;
    const active = this.activeResources;
    const initial = active?.mcp.filter(s => s.name === source);
    if (!active || initial?.length !== 1 || this.tools.has(alias)) return false;
    const id = `mcp__${source.replace(/[^a-zA-Z0-9_-]/g,'_')}__${name}`;
    const category = toolCategory(id);
    const request = {...this.engine.request(this.record),paths:this.paths};
    if (request.policy?.readOnly || this.spec.policy.readOnly) return false;
    const resolver = this.registry.resources;
    const resources = resolver.invocationPolicy ? await resolver.invocationPolicy(request)
      : resolver.liveInventoryOnly ? null : (await resolveResources(resolver,request)).resources;
    if (!resources || !this.acceptsCapability(epoch,turnId) || active !== this.activeResources ||
        !isDeepStrictEqual(resources.mcp.filter(s => s.name === source), initial)) return false;
    return [active,resources].every(r => {
      const policy = effectivePolicy(r.tools,!this.spec.policy.interactive);
      return !r.cosyeeTools.some(t => t.name === alias) && toolAllowed(policy,id,category,false,name) &&
        toolAllowed({...policy,only:undefined},`mcp__cosyee__${alias}`,category,false,alias);
    });
  }
  private hubRunner?: HubRunner;
  private hub?: ReturnType<typeof hubAttempt>;

  bindHub(runner: object, port: HubRunner['port'], registered: HubRunner['registered']) {
    if (this.hubRunner || this.startup || this.live || !this.persistent || this.record.kind !== 'chat') {
      throw fault('CONFLICT', '不能接管现有运行实例');
    }
    this.hubRunner = { runner, port, registered };
    restrictHub(this.spec);
  }

  private startup?: Startup;
  // 归还账号会清掉 startup；单轮 close 仍需核对此次失败启动的回收结果。
  private oneshotCleanup?: Promise<void>;
  private recoveryCheck?: () => boolean;
  private staleRecovery?: string;
  private recoveryConflictCommitted = false;
  private writeConflict = false;
  private pendingStops = 0;
  private queuedWhileClosing = false;
  private leave?: (starting: boolean) => void;
  private readonly temporaryIds = new Set<string>();
  private readonly knownTurns = new Set<string>();
  private steerOwner?: { live: DriverSession; turnId: string; token: string };
  private readonly traces = new ReceiptTraces();
  private output?: OutputCursor;

  private isolateCompaction() {
    if (!this.persistent) return;
    this.writeBound(saved => {
      if (isDeepStrictEqual(saved.native, this.record.native)) this.store.receipts.lifecycle.isolate(this.sessionId);
    });
  }

  private outputSegment(ids: readonly string[] = []) {
    if (!this.persistent) return;
    this.output = new OutputCursor(ids, batch => {
      try {
        this.writeBound(saved => {
          if (isDeepStrictEqual(saved.native, this.record.native)) this.store.receipts.lifecycle.observe(this.sessionId, batch);
        });
      } catch {
        // 回执失败不能吞掉输出或逐 token 重试；保留持久未决项。
        this.registry.options.log?.('warn', '模型输出回执保存失败');
      }
    });
  }
  private activeAssembly?: PolicyAssembly;
  private readonly steering = new Map<string, {
    trace?: ReceiptAttempt;
    turnId: string; item: EngineQueueItem; claim?: DeliveryClaim; consumed: boolean; outsideQueue: boolean;
  }>();
  // 落库失败的已消费插话，待后续回合收尾、启动或关闭时补存。
  private readonly unsavedSteers = new Map<string, { turnId: string; item: EngineQueueItem; claim: DeliveryClaim }>();
  // 只认首次加载的对象，不能让同号替换或新暂扣借用冷恢复资格。
  private readonly loadedQueue = new WeakSet<EngineQueueItem>();
  private unsent?: Map<string, string>;
  private selectable?: EngineQueueItem[];
  private hasBlocked = false;
  private temporaryCompaction: unknown;
  private queueHeld = false;
  private pendingDelivery?: Delivery;
  private get pending() { return this.pendingDelivery; }
  private set pending(next: Delivery | undefined) {
    this.pendingDelivery = next;
    const control = this.prompting;
    if (control && control.delivery !== next) {
      control.wake();
      if (control.settled) this.prompting = undefined;
    }
  }
  // One control window per prompt. It never owns delivery receipts or a terminal outcome.
  private prompting?: {
    delivery: Delivery; live: DriverSession; ready: Promise<void>; wake: () => void;
    interrupt?: Promise<boolean>;
    settled?: boolean;
  };
  private unknown = new Map<string, { attempt: string; item: EngineQueueItem }>();
  // 仅跟踪故障实例留下的原卡对象。下一代复用编号时，不能在受理前覆盖它。
  private replacements?: Map<EngineEventMap['request'], { request: EngineEventMap['request']; turnId?: string } | undefined>;
  private failedStart?: {
    turnId: string; active: boolean; unconfirmed: Set<string>; claim?: DeliveryClaim;
    settled?: boolean;
    closed: Map<string, { reason: string; ts?: number }>;
    reused: Set<string>; cancelled: Set<string>;
  };
  private stopping = false;
  /** 正在被用户停止的回合。有的引擎只能靠退出进程来停 */
  private interruptedTurn?: string;
  /** 为停止回合而退出，随后会自己重启并续发排队消息，不算会话结束 */
  resuming = false;
  private hostClosing = false;
  private suspended?: string;
  private readonly compaction: CompactionWatchdog;
  /** 本次压缩开始时的上下文用量，完成时据此判断引擎有没有报过新值 */
  private compactBase?: number | null;
  /** 旧用量作废的时间。引擎再报新值前，驱动缓存里更早的用量不可信 */
  private contextResetAt?: number;
  private notifications: EngineEvent[] = [];
  private persistDepth = 0;
  private dispatching = false;
  /** 父身份持久化失败时的单次启动兜底，驱动退出或停止时清除。 */
  private launchParent?: SessionParent;
  /** 分支续接显式覆写的本次启动父会话来源，仅影响本次启动，不改持久归属。 */
  private launchSourceOverride?: string;
  /** 会话属性快照；在构造、配置变更、父身份变更与启动/换进程时更新，事件热路径直接读取。 */
  spec: SessionSpec;

  constructor(readonly engine: LocalEngine, public record: RecordData,
      private readonly recoveryHint = '当前需重新打开服务才能继续。') {
    this.registry = engine.registry;
    this.sessionId = record.sessionId;
    this.machine = engine.machine;
    this.spec = engine.specFor(record);
    // 队列、回退意图、保留轮和用量必须来自同一份数据库快照。
    const initial = this.persistent ? this.store.readSnapshot(() => {
      const projection = this.store.hasMailboxRows(this.sessionId) ? this.registry.mailbox.projection(this.sessionId) : undefined;
      const lastTurn = this.store.lastTurn(this.sessionId);
      const usage = lastTurn ? [...this.store.usages(this.sessionId, lastTurn.turnId)] : [];
      this.unsettledRewind = this.store.intents('rewind', this.sessionId)[0]?.step === 'started';
      return { projection, lastTurn, usage };
    }) : undefined;
    if (initial?.projection) {
      this.unknown = initial.projection.unknown;
      this.unsent = initial.projection.unsent;
    }
    this.stream = new SessionEvents(this.sessionId, {
      egress: this.registry.placement.egress(record.account),
      settings: { model: record.model, effort: record.effort, revision: record.revision },
      ...(record.lastContext && { context: record.lastContext }),
      requests: (record.requests ?? []).map((r) => ({ ...r, stale: true })),
      queue: initial?.projection?.queue ?? [],
      lastTurn: initial?.lastTurn ?? null,
      usage: initial?.usage ?? [],
    }, this.registry.options);
    for (const item of this.current.queue) this.loadedQueue.add(item);
    this.indexHeld(this.selectQueue(this.current.queue));
    const publish = this.stream.publish.bind(this.stream);
    this.stream.publish = (...params) => {
      const event = publish(...params);
      if (this.registry.options.onEvent) {
        this.notifications.push(event);
        this.flushNotifications();
      }
      return event;
    };
    this.compaction = new CompactionWatchdog({
      publish: (data) => this.stream.publish('compaction', data),
      currentTurnId: () => this.current.turn?.turnId,
      interrupt: (turnId) => { void this.interrupt({ turnId }).catch(() => {}); },
    });
  }

  get store() { return this.registry.store; }
  get current() { return this.stream.state; }
  get busy() { return !!this.current.turn || !!this.pending; }
  get awaitingTurnStart() {
    const claim = this.pending?.claim;
    return !!claim && this.prompting?.delivery === this.pending && this.registry.mailbox.isDelivering(claim.attempt);
  }
  refreshSpec(overrides?: { cwd?: string; parent?: SessionParent }): SessionSpec {
    this.spec = this.engine.specFor({
      ...this.record,
      cwd: overrides?.cwd ?? this.record.cwd,
      parent: overrides && 'parent' in overrides
        ? overrides.parent
        : this.launchParent !== undefined ? this.launchParent : this.record.parent,
    });
    if (this.hubRunner) restrictHub(this.spec);
    return this.spec;
  }
  overrideLaunchParent(parentSessionId: string): () => void {
    const prev = this.launchSourceOverride;
    this.launchSourceOverride = parentSessionId;
    return () => {
      if (this.launchSourceOverride === parentSessionId) this.launchSourceOverride = prev;
    };
  }
  owns(ref: AccountRef) { return !!this.leave && accountKey(ref) === accountKey(this.record.account); }
  private get persistent() { return !this.record.ephemeral; }
  private knownTurn(turnId: string) {
    return this.current.turn?.turnId === turnId || this.current.lastTurn?.turnId === turnId
      || (this.persistent ? this.store.hasTurn(this.sessionId, turnId) : this.knownTurns.has(turnId));
  }

  check() {
    if (this.invalid || this.engine.closing) throw fault('SESSION_CLOSED', '会话已释放');
  }

  // 只串行化控制命令，驱动回报直接折叠，不等当前命令完成。
  private serial<T>(fn: () => Promise<T>, shutdown: boolean | 'close' = false): Promise<T> {
    const closing = this.pendingStops > 0;
    const operation = this.chain.then(async () => {
      if (shutdown !== true) this.check();
      if (!shutdown) this.checkWritable();
      // 关闭回调重入排队时，轮到它执行可能已经没有待处理的关闭了。
      this.queuedWhileClosing = closing;
      try { return await fn(); } catch (e) { throw asFault(e); }
      finally { this.queuedWhileClosing = false; }
    });
    this.chain = operation.then(() => {}, () => {});
    return operation;
  }

  private async checkCleanup(startup: Startup) {
    // 旧代只观察自己的回收或首个错误，不能排在等待本次账号排空的新命令后面。
    if (!startup.cleanupError) await (startup.releasing ?? startup.attempt.cleanup);
    if (startup.cleanupError) throw startup.cleanupError;
  }

  private serialStop(fn: () => Promise<void>, mode: 'close' | 'shutdown' | 'drain' | 'remove' = 'remove') {
    // abort 监听器也可能重入。先挡住排在关闭前的启动，最后一次关闭完成后再放行。
    this.pendingStops++;
    this.retireHub();
    const starting = this.live ? undefined : this.startup;
    // 已进入 driver.start 的恢复交付由原串行命令结算，账号排空仍可撤销。
    if (starting && (!starting.startingRecovery || mode === 'drain')) starting.attempt.cancel();
    return this.serial(async () => {
      // 未确认退出时账号不会归还。单轮仍先关闭会话，再核对完整清理结果。
      const cleanup = mode === 'close' ? this.oneshotCleanup : undefined;
      if (starting && !cleanup) await this.checkCleanup(starting);
      await fn();
      if (cleanup) await cleanup;
    }, mode === 'close' || mode === 'remove' ? 'close' : true).finally(() => { this.pendingStops--; });
  }

  get recoveryInvalidated() { return !!this.staleRecovery; }
  get canReacquire() {
    return this.recoveryInvalidated && this.recoveryConflictCommitted && !this.recoveryCheck
      && !this.invalid && !this.engine.closing && !this.hostClosing && !this.stopping && !this.pendingStops
      && !this.queuedWhileClosing && !this.startup && !this.live && !this.leave && !this.pendingExit
      && (!this.busy || (this.writeConflict && !this.pending)) && !this.failedStart && !this.steering.size && !this.persistDepth;
  }

  private checkWritable() {
    if (this.staleRecovery) throw fault('SESSION_CLOSED', this.staleRecovery);
  }

  private checkDelivery() {
    if (this.suspended) throw fault('CONFLICT', '会话已暂停，未发送');
  }

  private checkStart() {
    this.checkDelivery();
    this.checkWritable();
    if (this.pendingStops || this.queuedWhileClosing) throw fault('CANCELLED', '引擎启动已取消');
  }

  describe(): EngineSessionInfo {
    const r = this.record;
    return structuredClone({
      sessionId: this.sessionId, account: r.account, cwd: r.cwd, kind: r.kind, parent: r.parent as EngineSessionInfo['parent'],
      title: r.title, status: this.current.status, model: r.model, effort: r.effort,
      createdAt: r.createdAt, lastActiveAt: r.lastActiveAt, resumable: this.persistent,
      epoch: this.stream.epoch, lastSeq: this.stream.seq, egress: this.current.egress,
      ...(r.resources !== undefined ? { resources: r.resources } : {}), paths: r.paths,
    });
  }

  changed() {
    if (this.persistent) this.registry.notify({ kind: 'session', machine: this.machine, info: this.describe() });
  }

  async info() { this.check(); return this.describe(); }
  state() { this.check(); return structuredClone(this.current); }
  events(after?: EventCursor, o?: { signal?: AbortSignal }) {
    this.check();
    return this.stream.events(after, o?.signal);
  }
  egress(info: EgressInfo) { this.stream.publish('egress', info); this.changed(); }
  invalidate() {
    this.retireHub();
    if (this.persistent) this.registry.mailbox.detach(this.sessionId);
    this.invalid = true; this.compaction.reset(); this.compactBase = undefined; this.stream.finish();
  }

  // 核对和局部写回共用写锁。只有暂扣标记也已提交，才允许退出后的新句柄接管。
  private writeBound(work: (saved: RecordData) => void, deferFailure = false, expected = this.record,
      owner = expected, reject = false) {
    this.checkWritable();
    if (!this.persistent) {
      work(expected);
      return true;
    }
    const committed = this.transaction(() => {
      const saved = this.store.get(this.sessionId);
      if (!reject && saved && this.registry.isCurrent(this) && owner === this.record && !saved.ephemeral
          && saved.sessionId === this.sessionId && saved.createdAt === expected.createdAt && saved.kind === expected.kind
          && saved.cwd === expected.cwd && isDeepStrictEqual(saved.account, expected.account)) {
        work(saved);
        return;
      }
      this.staleRecovery = '会话绑定已变更，旧会话已停止写入。' + this.recoveryHint;
      this.writeConflict = true;
      if (saved && saved.createdAt === expected.createdAt && saved.kind === expected.kind) {
        this.store.receipts.retainUnsent(this.sessionId, this.activeQueue,
          JSON.stringify([accountKey(expected.account), expected.cwd]));
      }
    }, deferFailure);
    if (this.writeConflict) {
      this.retireHub();
      this.recoveryConflictCommitted = committed;
      if (!this.leave) this.releaseConflictedDelivery();
      const live = this.live;
      if (live && !this.stopping) {
        // 不从同步驱动回调重入 close；返回或失败都不能代替真实 exit。
        void Promise.resolve().then(() => {
          if (this.live === live && !this.stopping) return live.close();
        }).catch(() => this.registry.options.log?.('warn', '旧会话关闭失败'));
      }
      this.checkWritable();
    }
    return committed;
  }

  /** 在回合结束之外保存当前上下文用量。用量只供显示，保存失败不影响引擎事件 */
  private saveContext() {
    const ctx = this.current.context;
    if (!ctx) return;
    const { detail: _, ...lastContext } = ctx;
    try {
      this.writeBound(row => { this.store.save({ ...row, lastContext }); });
      this.record.lastContext = lastContext;
    } catch {
      this.registry.options.log?.('warn', '上下文用量保存失败');
    }
  }

  /** 旧用量不再成立，而引擎没有给出新值：有估算用估算，否则记为未知 */
  resetContext(usedTokens: number | null = null) {
    const old = this.current.context ?? this.record.lastContext;
    if (!old && usedTokens === null) return;
    const { windowTokens = null, compactAt } = old ?? {};
    const asOf = Date.now();
    this.stream.publish('context', { usedTokens, windowTokens, estimated: usedTokens !== null, asOf,
      percent: usedTokens !== null && windowTokens ? usedTokens * 100 / windowTokens : null,
      ...(compactAt !== undefined && { compactAt }) });
    this.contextResetAt = asOf;
  }

  /** 冷会话（无运行中驱动）改模型后清掉旧模型的窗口、百分比与压缩线并落盘 */
  clearModelContext() {
    const old = this.current.context ?? this.record.lastContext;
    if (!old || (old.windowTokens === null && old.percent === null && old.compactAt === undefined)) return;
    const asOf = Date.now();
    this.stream.publish('context', {
      usedTokens: old.usedTokens,
      windowTokens: null,
      percent: null,
      estimated: old.estimated,
      asOf,
    });
    this.contextResetAt = asOf;
    this.saveContext();
  }

  /** 压缩已完成：引擎报过新用量就保存，否则作废压缩前的值。before 为 undefined 表示没收到开始事件 */
  private settleCompaction(before: number | null | undefined, after: number | null | undefined) {
    const used = this.current.context?.usedTokens;
    // 数值与压缩前相同的是重发的旧值；没有开始事件时分不清先后，只认完成事件自带的数值。
    if (before === undefined ? used !== after : (used ?? null) === before) this.resetContext(after ?? null);
    this.saveContext();
  }

  /** 有一次回退没等到结果，处理别的操作前要先结清 */
  unsettledRewind = false;

  refreshQueue(confirmed?: DeliveryClaim, frozen?: string) {
    const consumed = new Set([...this.unsavedSteers.keys(), ...(this.failedStart?.unconfirmed ?? [])]);
    const next = this.registry.mailbox.projection(this.sessionId, { confirmed, frozen, consumed });
    const previous = new Map(this.current.queue.map(item => [item.messageId, item]));
    const items = next.queue.map(item => {
      const old = previous.get(item.messageId);
      return old && !next.unknown.has(item.messageId) && isDeepStrictEqual(old, item) ? old : item;
    });
    this.unknown = next.unknown;
    this.unsent = next.unsent;
    this.queue(items, true);
    return items;
  }

  saveConfiguration(record: RecordData, apply: (saved: RecordData) => void) {
    this.writeBound(saved => {
      apply(saved);
      if (this.store.save(saved) !== true && this.persistent) throw fault('INTERNAL', '配置保存失败');
    }, false, record);
  }

  private releaseConflictedDelivery() {
    // 只释放进程内占用，原输入、未决凭证和回合均留在库中，不合成回执或结束事件。
    const pending = this.pending;
    const claim = pending?.claim ?? this.failedStart?.claim;
    if (claim) this.finishClaim(claim);
    this.pending = undefined;
    this.failedStart = undefined;
    this.pendingExit = undefined;
    if (pending) this.holdDelivery(pending);
  }

  private rememberRequests(ending?: RecordData, hostClosing = this.hostClosing, requests = this.current.requests) {
    // 宿主关闭时保留磁盘上的待答快照，冷启动时标 stale。
    if (hostClosing && this.current.turn && this.record.requests?.length) return;
    if (ending) {
      ending.requests = requests.length ? requests.filter(r => r.stale) : requests;
      if (!this.persistent) return;
      this.checkWritable();
      const current = this.registry.isCurrent(this);
      if (!current || this.store.save(ending, this.record, 'requests') !== true) {
        this.writeBound(() => {}, false, this.record, this.record, !current);
        throw fault('INTERNAL', '回合结束时会话未保存');
      }
      return;
    }
    this.writeBound(row => { this.store.save({ ...row, requests }); });
    this.record.requests = requests;
  }

  private closeRequests(reason: string, persist = true) {
    this.publishPersisted(() => {
      for (const request of this.current.requests) {
        if (!request.stale) this.stream.publish('request.closed', { requestId: request.requestId, reason });
      }
    }, persist ? () => this.rememberRequests() : undefined);
  }

  private notifyEvent(event: EngineEvent) {
    const listener = this.registry.options.onEvent;
    if (!listener) return;
    let copy: EngineEvent;
    try {
      copy = structuredClone(event);
    } catch {
      console.warn('会话事件克隆失败，跳过本次通知', event.kind, event.seq);
      return;
    }
    try {
      listener(this.sessionId, copy);
    } catch {
      this.registry.options.log?.('warn', '会话事件监听器执行失败');
    }
  }

  private flushNotifications() {
    if (this.persistDepth || this.dispatching || !this.notifications.length) return;
    this.dispatching = true;
    try {
      // 监听器同步重入时，新事件排在当前批次之后，由最外层继续派发。
      while (this.notifications.length) {
        const batch = this.notifications;
        this.notifications = [];
        for (const event of batch) this.notifyEvent(event);
      }
    } finally {
      this.dispatching = false;
    }
  }

  /** 最外层落盘成功才派发，失败只撤销本层及其嵌套调用追加的通知。 */
  private publishPersisted(emit: () => void, persist?: () => void) {
    const start = this.notifications.length;
    this.persistDepth++;
    try {
      emit();
      persist?.();
    } catch (error) {
      this.notifications.length = start;
      throw error;
    } finally {
      this.persistDepth--;
    }
    this.flushNotifications();
  }

  private transaction(work: () => void, deferFailure = false) {
    let committed = false;
    try {
      this.publishPersisted(() => {
        this.store.transaction(work);
        committed = true;
      });
    } catch (error) {
      // 提交后派发通知的异常不是写库失败，不能重试事务。
      if (!deferFailure || committed) throw error;
    }
    return committed;
  }

  private holdDelivery({ claim, trace }: Delivery) {
    trace?.observe('unconfirmed');
    if (claim) this.refreshQueue(undefined, claim.attempt);
  }

  private blockedDelivery() {
    return this.unknown.size > 0 || (this.persistent && this.store.receipts.hasPending(this.sessionId));
  }

  // 只处置调用时可见的最早一组占用。活驱动仍可能补报 start，不能靠超时或报错判定它已退出。
  async resolveUnknown(messageId: string, action: DeliveryChoice): Promise<boolean> {
    const captured = this.unknown.get(messageId);
    const { generation, live, leave, startup, record } = this;
    const { queue: before, lastTurn } = this.current;
    const account = accountKey(record.account);
    const cwd = record.cwd;
    const sameDriver = () => this.generation === generation && this.live === live
      && this.leave === leave && this.startup === startup;
    // 预热成功仍持有 startup 和 leave；只有同代已就绪的空闲驱动或完全离场才可处置。
    const idle = () => this.live
      ? !!this.leave && !!this.startup && !this.startup.startingRecovery && !this.startup.releasing
        && !this.startup.cleanupError && this.current.status === 'idle' && !this.restart
        && !this.current.requests.length && this.current.compaction?.phase !== 'running'
        && !this.current.background.some(task => task.state === 'running')
      : !this.leave && !this.startup;
    const current = (queue: readonly EngineQueueItem[]) => !this.invalid && !this.engine.closing
      && !this.stopping && !this.pendingStops && !this.queuedWhileClosing && !this.pendingExit
      && !this.failedStart && !this.busy && idle() && this.registry.isCurrent(this) && this.record === record
      && accountKey(record.account) === account && record.cwd === cwd
      && this.current.queue === queue && this.current.lastTurn === lastTurn;
    const eligible = captured && !this.registry.mailbox.isDelivering(captured.attempt) && current(before);
    return this.serial(async () => {
      if (!eligible || !captured || this.registry.mailbox.isDelivering(captured.attempt) || this.unknown.get(messageId) !== captured
          || !sameDriver() || !current(before) || !['resend', 'discard', 'confirm'].includes(action)) return false;
      const { store, sessionId } = this;
      const { attempt } = captured;
      const members = before.filter(item => this.unknown.get(item.messageId)?.attempt === attempt);
      const active = this.activeQueue;
      const index = active.indexOf(members[0]);
      if (index < 0 || !members.includes(captured.item) || active.slice(0, index).some(q => this.unknown.has(q.messageId))) return false;
      const existing = new Set(before.map(item => item.messageId));
      const resolved = store.transaction(() => {
        const blocked = store.receipts.blocked(sessionId);
        const group = blocked.filter(row => row.attempt === attempt);
        if (blocked[0]?.attempt !== attempt || group.length !== members.length
            || group.some(({ item }, i) => this.unknown.get(item.messageId)?.item !== members[i]
              || active[index + i] !== members[i])
            || (action === 'resend' && !store.receipts.matchesBinding(sessionId, attempt, JSON.stringify([account, cwd])))) return false;
        const result = this.registry.mailbox.settleAttempt(sessionId, attempt, action, () => this.adoptDelivery(attempt, members));
        if (!result) return false;
        if (result.length !== (action === 'resend' ? group.length : 0)
            || new Set(result.map(item => item.messageId)).size !== result.length
            || result.some(item => !item.messageId || existing.has(item.messageId)
              || (!this.deliverable(item) && item.state !== 'held'))) {
          throw fault('INTERNAL', '交付处置结果无效');
        }
        return true;
      });
      if (!resolved) return false;
      // 只公布结清结果，是否续跑或放行队尾由宿主决定。
      this.registry.mailbox.publishSettlement(sessionId, members.map(item => item.messageId));
      return true;
    });
  }

  /** 引擎已收下但没等到开轮回执：补记成中断回合，由重启续跑接着做，不重发原文。 */
  private adoptDelivery(attempt: string, items: readonly EngineQueueItem[]) {
    const { store, sessionId, record } = this;
    const turn = store.receipts.turnOf(sessionId, attempt);
    if (!turn) return;
    const known = store.hasTurn(sessionId, turn.turnId);
    if (turn.steer && !known) return;
    if (!known) {
      const messageIds = items.map(item => item.messageId);
      const storage = storageFor(record.account.type);
      // 补记仍按断电前的发送时间记录开轮。
      store.start(sessionId, { turnId: turn.turnId, messageIds, startedAt: items[0].at, startedBy: 'message' },
        storage && 'anchor' in storage ? storage.anchor(messageIds) : undefined, true);
    }
    for (const item of items) store.user(record, turn.turnId, item, turn.steer ? 'next' : 'start');
  }

  // 只在装载和改队时计算。可见队列仍是恢复守卫捕获的完整快照。
  private selectQueue(items: EngineQueueItem[]) {
    const bindings = this.unsent;
    this.selectable = undefined;
    if (!bindings?.size) return items;
    const kept = new Map<string, string>();
    const active = items.filter(item => {
      const digest = bindings.get(item.messageId);
      if (digest === undefined || !this.loadedQueue.has(item)) return true;
      kept.set(item.messageId, digest);
      return false;
    });
    this.unsent = kept.size ? kept : undefined;
    this.selectable = kept.size ? active : undefined;
    return this.selectable ?? items;
  }

  private get activeQueue() { return this.selectable ?? this.current.queue; }

  private deliverable(item: EngineQueueItem) {
    return (item.state === undefined || item.state === 'pending') && item.heldReason === undefined;
  }

  private recoverableHeld(item: EngineQueueItem) {
    return this.loadedQueue.has(item)
      && (item.state === undefined || item.state === 'pending' || item.state === 'held')
      && (item.heldReason === 'compact' || item.heldReason === 'restart');
  }

  private recoverable(items: readonly EngineQueueItem[]) {
    return items.every(item => this.deliverable(item) || this.recoverableHeld(item));
  }

  private indexHeld(items: readonly EngineQueueItem[]) {
    this.hasBlocked = items.some(item => !this.deliverable(item));
  }

  private queue(items: EngineQueueItem[], refreshHeld = this.hasBlocked) {
    const active = this.selectQueue(items);
    if (refreshHeld) this.indexHeld(active);
    this.queueHeld = false;
    this.stream.publish('queue', { items });
  }

  // 原条目是回执和撤回的身份。正文只在调用驱动时生成，不能回写原条目。
  consumeCompact?: (id: string, messageId: string) => void;
  // driverPrefix 只随本次驱动投递发送，不写入宿主用户正文和广播帧。
  renderInput?: (item: EngineQueueItem) => { body: EngineQueueItem; driverPrefix?: string; committed: () => void } | undefined;
  private readonly rendered = new WeakMap<EngineQueueItem, { body: EngineQueueItem; committed: () => void }>();

  private saveDelivery(record: RecordData, turnId: string, item: EngineQueueItem, mode: 'start' | 'later' | 'next',
      claim?: DeliveryClaim) {
    if (!claim?.ids.includes(item.messageId)) this.store.acknowledge(this.sessionId, item.messageId);
    const body = this.rendered.get(item)?.body ?? item;
    this.store.user(record, turnId, body, mode);
    // 开轮后、宿主收到事件前崩溃也不能再次带回同一份内容。
    const inject = body.meta?.compactInject;
    if (typeof inject === 'string') this.consumeCompact?.(inject, body.messageId);
  }

  private publishConsumption(item: EngineQueueItem, claim?: DeliveryClaim) {
    if (claim) this.refreshQueue(claim);
    else if (this.current.queue.includes(item)) this.queue(this.current.queue.filter(q => q !== item));
  }

  private delivered(item: EngineQueueItem, mode: 'start' | 'later' | 'next') {
    const rendered = this.rendered.get(item);
    if (rendered) {
      this.rendered.delete(item);
      try { rendered.committed(); } catch (error) {
        this.stream.publish('notice', { level: 'warn', message: asFault(error).message });
      }
    }
    this.stream.publish('message', userFrame(rendered?.body ?? item, mode));
  }

  private saveSteer(turnId: string, item: EngineQueueItem, claim: DeliveryClaim, retry = false) {
    this.store.transaction(() => {
      this.confirmClaim(claim);
      if (!retry || this.store.hasTurn(this.sessionId, turnId)) {
        this.saveDelivery(this.record, turnId, item, 'next', claim);
      }
    });
    this.finishClaim(claim);
  }

  private finishClaim(claim: DeliveryClaim) {
    this.registry.mailbox.finishAttempt(this.sessionId, claim.attempt);
  }

  private saveUnsavedSteers() {
    if (!this.unsavedSteers.size) return;
    for (const [id, { turnId, item, claim }] of this.unsavedSteers) {
      try {
        this.saveSteer(turnId, item, claim, true);
        this.unsavedSteers.delete(id);
      } catch {
        // 单项不可写不阻塞其余项和收尾、启动、关闭，后续时机再补存。
      }
    }
  }

  private publishStart(turn: EngineEventMap['turn.start'], ts: number, delivery?: Delivery) {
    this.stream.publish('turn.start', turn, ts);
    if (!delivery) return;
    this.pending = undefined;
    delivery.accepted = true;
    if (delivery.claim) this.finishClaim(delivery.claim);
    // 无尾批次的系统头不在 inputs 中，不改变队列，也不能插入额外的空队列事件。
    if (delivery.batch?.length !== 0 || delivery.interrupted) this.publishConsumption(delivery.item, delivery.claim);
    this.delivered(delivery.item, delivery.queued ? 'later' : 'start');
    for (const item of delivery.batch ?? []) this.delivered(item, 'later');
  }

  private startTurn(data: EngineEventMap['turn.start'] & { anchor?: string }, ts: number) {
    if (this.current.turn || this.current.lastTurn?.turnId === data.turnId) return;
    const pending = this.pending;
    if (data.startedBy === 'message' && data.turnId !== pending?.turnId) return;
    const { anchor, ...turn } = data;
    const delivery = pending?.turnId === turn.turnId ? pending : undefined;
    if (delivery?.claim) {
      // 即使首步写库失败也已见到回执，迟拒不能再解除占用；保留 pending 允许原回执重报。
      delivery.reported = true;
      const { ids } = delivery.claim;
      if (turn.startedBy !== 'message' || turn.messageIds?.length !== ids.length
          || turn.messageIds.some((id, i) => id !== ids[i])) return;
    }
    const matched = delivery && turn.startedBy === 'message' && turn.messageIds?.length === 1 + (delivery.batch?.length ?? 0)
        && turn.messageIds.every((id, i) => id === (i ? delivery.batch?.[i - 1] : delivery.item)?.messageId);
    if (matched) delivery.trace?.observe('turn.start');
    const requests = this.current.requests;
    let next: RecordData | undefined;
    let replacements: EngineEventMap['request'][] | undefined;
    let closed: { requestId: string; reason: string }[] = [];
    if (this.record.requests?.length && this.persistent && turn.startedBy === 'message' && delivery
        && (!requests.length || requests.some(r => r.stale))) {
      // 显式 close 后复用同一句柄时，旧快照只留在磁盘上。不能提前改动流、重放或 record。
      const kept = requests.filter(r => !r.stale);
      replacements = this.replacements && requests.flatMap(r => {
        const candidate = this.replacements?.get(r);
        return candidate && (!candidate.turnId || candidate.turnId === turn.turnId) ? [candidate.request] : [];
      });
      if (replacements) kept.push(...replacements);
      next = { ...this.record, requests: kept };
      closed = requests.filter(r => r.stale).map(({ requestId }) => ({
        requestId, reason: requestId === delivery.replyTo ? 'answered' : 'cancelled',
      }));
    }
    this.publishPersisted(() => {
      let started = false;
      if (this.persistent) {
        let missed = false;
        try {
          this.store.transaction(() => {
            // start 将替换 inflight；先在同一写事务内核实原回合和领取者。
            if (delivery?.interrupted !== undefined && delivery.claim
                && (!this.store.hasInflight(this.sessionId, delivery.interrupted)
                  || !this.store.receipts.hasPending(this.sessionId, delivery.claim.attempt, delivery.interrupted))) {
              throw fault('CONFLICT', '中断回合已变更');
            }
            this.store.start(this.sessionId, turn, anchor);
            started = true;
            if (next && this.store.save(next, this.record, 'requests') !== true) {
              missed = true;
              throw fault('INTERNAL', REQUEST_SAVE_ERROR);
            }
            if (delivery) {
              if (delivery.claim) this.confirmClaim(delivery.claim);
              this.saveDelivery(next ?? this.record, turn.turnId, delivery.item,
                delivery.queued ? 'later' : 'start', delivery.claim);
              for (const item of delivery.batch ?? []) {
                this.saveDelivery(next ?? this.record, turn.turnId, item, 'later', delivery.claim);
              }
            }
          });
        } catch (error) {
          // 开轮已回滚；另起写事务区分 IGNORE 和换绑，不能把暂扣标记一起回滚。
          if (missed) this.writeBound(() => {});
          if (!started || !delivery) throw error; // 首步失败仍允许驱动重报同一回执。
          this.failStart(delivery);
          return;
        }
      }
      if (next) {
        this.replacements = undefined;
        this.record.requests = next.requests;
        for (const close of closed) this.stream.publish('request.closed', close, ts);
      }
      this.outputSegment(matched ? turn.messageIds : undefined);
      this.publishStart(turn, ts, delivery);
      if (delivery && !delivery.hubCancelled && this.interruptedTurn !== data.turnId) this.hub?.start(data);
      if (delivery && replacements?.length) {
        delivery.replacements = replacements;
        for (const request of replacements) this.stream.publish('request', request, ts);
      }
    });
    if (!this.persistent) this.knownTurns.add(data.turnId);
    this.changed();
  }

  private confirmClaim(claim: DeliveryClaim) {
    const { store, sessionId } = this;
    if (!store.receipts.confirm(claim, id => store.acknowledge(sessionId, id))) {
      throw fault('CONFLICT', '交付凭据已变更');
    }
  }

  // 已有匹配回执。回滚开轮后单独留下去重凭据，绝不再投递整批或清掉未接收的队尾。
  private confirmFailedStart() {
    const failed = this.failedStart;
    if (!failed) return;
    const { unconfirmed, claim } = failed;
    if (!claim || !unconfirmed.size) return;
    const { store, sessionId } = this;
    if (failed.settled) {
      // 仅重试已整组提交、但当时未能清空的原输入，绝不再次领取或确认。
      for (const id of unconfirmed) {
        try {
          store.acknowledge(sessionId, id);
          unconfirmed.delete(id);
        } catch { /* 仍由本次已提交的凭据保护。 */ }
      }
      return;
    }
    const remaining = new Set<string>();
    try {
      store.transaction(() => {
        if (claim.ids.length === 1) return this.confirmClaim(claim);
        // 只有整批已受理后的补偿允许隔离单项 ack 故障。正常开轮仍须全部成功。
        if (!store.receipts.confirm(claim, id => {
          try { store.transaction(() => store.acknowledge(sessionId, id)); }
          catch { remaining.add(id); }
        })) throw fault('CONFLICT', '交付凭据已变更');
      });
    } catch {
      return; // 登记、整组 CAS 或提交失败时保留完整原占用。
    }
    failed.settled = true;
    failed.unconfirmed = remaining;
    this.finishClaim(claim);
    this.refreshQueue(claim);
  }

  private failStart(delivery: Delivery) {
    delivery.accepted = true;
    this.pending = undefined;
    const { turnId, item, batch } = delivery;
    const unconfirmed = new Set([item.messageId, ...(batch ?? []).map(q => q.messageId)]);
    const failed: NonNullable<Session['failedStart']> = {
      turnId, active: true, unconfirmed, claim: delivery.claim,
      closed: new Map<string, { reason: string; ts?: number }>(),
      reused: new Set<string>(), cancelled: new Set<string>(),
    };
    this.failedStart = failed;
    this.confirmFailedStart();
    if (!failed.settled) this.publishConsumption(item, delivery.claim);
    const message = failed.unconfirmed.size
      ? '引擎已接收消息，但无法保存交付凭据。自动投递已暂停，请修复存储后再继续。'
      : '引擎已接收消息，但开轮保存失败。请检查存储，勿重复发送。';
    this.stream.publish('notice', { level: 'warn', code: 'INTERNAL', message });
    this.stream.publish('status', { status: 'idle', error: fault('INTERNAL', message).error });
    // 不能从驱动的同步 emit 回调重入 interrupt，也不能中断已经结束的回合。
    void Promise.resolve().then(() => {
      if (failed.active && this.failedStart === failed && !this.stopping) {
        this.revokeHubTurn();
        return this.live?.interrupt();
      }
    }).catch(() => this.registry.options.log?.('warn', '未能中断保存失败的回合'));
  }

  private finishSteers(project = true) {
    this.steerOwner = undefined;
    this.attemptedSteers.clear();
    if (!this.steering.size) return;
    // 结束或失联都不是未读证明。只解除本代占用，原件仍由未决凭证保护。
    let refresh = false;
    for (const { claim, trace } of this.steering.values()) {
      trace?.observe('unconfirmed');
      if (!claim) continue;
      this.finishClaim(claim);
      refresh = true;
    }
    this.steering.clear();
    if (refresh && project) this.refreshQueue();
  }

  private end(data: EngineEventMap['turn.end'], ts = Date.now(), exitHostClosing?: boolean) {
    this.output = undefined;
    this.hub?.end();
    this.saveUnsavedSteers();
    const turn = this.current.turn;
    if (!turn) return;
    // 先保存收尾后的快照，提交成功再改内存和重放窗口。
    const next = { ...this.record, lastActiveAt: ts };
    const ctx = this.current.context;
    if (ctx) {
      // 明细只服务于当前面板，不随会话保存。
      const { detail: _, ...brief } = ctx;
      next.lastContext = brief;
    }
    // drain 等到自然结束时，不保留请求或中断标记。
    const hostClosing = (exitHostClosing ?? this.hostClosing) && data.outcome !== 'ok';
    this.checkWritable();
    const keep = hostClosing && !!this.record.requests?.length;
    if (!keep) next.requests = this.current.requests.filter(r => r.stale);
    if (this.persistent) {
      const current = this.registry.isCurrent(this);
      let verify = !current;
      try {
        this.transaction(() => {
          if (!current) throw fault('SESSION_CLOSED', '会话已释放');
          const saved = !keep && this.store.save(next, this.record, 'end') === true;
          if (!keep && !saved) {
            verify = true;
            throw fault('INTERNAL', '回合结束时会话未保存');
          }
          // 保留待答时由 end 的补时间 UPDATE 核对绑定，失败后才需要复查。
          verify = keep;
          this.store.end(this.sessionId, turn, data, ts,
            (hostClosing || this.suspended === turn.turnId) && data.outcome === 'interrupted', saved, this.record);
          verify = false;
        });
      } catch (error) {
        if (error instanceof SyntaxError || error instanceof DamagedRecord) {
          // 坏记录不能补存，也不能在隔离后再读投影或唤醒下一轮。
          this.registry.mailbox.isolate(this.sessionId);
          this.finishSteers(false);
          this.closeRequests('cancelled', false);
          this.stream.publish('turn.end', { outcome: 'error', error: fault('INTERNAL', '回合记录损坏').error }, ts);
          if (exitHostClosing === undefined) this.changed();
          return;
        }
        // 外层已回滚，暂扣标记必须独立提交。普通存储故障仍按原退出路径补存。
        if (verify) this.writeBound(() => {}, false, this.record, this.record, !current);
        if (exitHostClosing !== undefined) return;
        throw error;
      }
    }
    if (exitHostClosing === undefined) this.hostClosing = hostClosing;
    this.finishSteers();
    this.record.lastActiveAt = ts;
    if (next.lastContext) this.record.lastContext = next.lastContext;
    this.record.requests = next.requests;
    this.closeRequests(data.outcome === 'interrupted' ? 'interrupted' : 'cancelled', false);
    this.stream.publish('turn.end', data, ts);
    if (exitHostClosing !== undefined) return; // 退出统一在 closed 后通知，不再泵送。
    this.changed();
    if (!this.stopping) {
      this.wake();
    }
  }

  // 故障轮没有自己的可见请求。只收口此前真实待答，退出后其余待答转为新消息续答。
  // 保存失败时保留原快照和已经确认的结果，下一次显式操作先补存，不能再次转交驱动。
  private saveFailedRequests() {
    const failed = this.failedStart;
    if (!failed || (this.live && !failed.closed.size)) return true;
    const stale: EngineEventMap['request'][] = [];
    const requests = this.current.requests.filter(r => !failed.closed.has(r.requestId)).map(r => {
      if (this.live || r.stale) return r;
      const next = { ...r, stale: true };
      stale.push(next);
      return next;
    });
    if (!stale.length && !failed.closed.size) return true;
    try {
      this.writeBound(row => {
        if (this.store.save({ ...row, requests }) !== true) throw fault('INTERNAL', REQUEST_SAVE_ERROR);
      });
    } catch (error) {
      if (this.writeConflict) throw error;
      this.stream.publish('status', { status: this.live ? 'idle' : 'exited',
        error: fault('INTERNAL', REQUEST_SAVE_ERROR).error });
      return false;
    }
    this.record.requests = requests;
    this.publishPersisted(() => {
      for (const [requestId, { reason, ts }] of failed.closed) this.stream.publish('request.closed', { requestId, reason }, ts);
      failed.closed.clear();
      for (const request of stale) this.stream.publish('request', request);
    });
    return true;
  }

  private pendingExit?: {
    data: Extract<DriverEvent, { kind: 'exit' }>['data'];
    hostClosing: boolean;
    staleSaved: boolean;
  };

  private exit(data: Extract<DriverEvent, { kind: 'exit' }>['data']) {
    this.compaction.reset();
    this.compactBase = undefined;
    if (!this.leave) return;
    if (this.staleRecovery || (this.recoveryCheck && !this.live && !this.current.turn && !this.current.requests.length)) {
      // 未接管的驱动只归还占用，不能拿本地待答快照覆盖新记录。
      if (this.writeConflict) this.releaseConflictedDelivery();
      this.releaseDriver();
      this.stream.publish('closed', { ...data, resumable: true });
      return;
    }
    const error = data.error ?? (data.reason === 'crashed' ? fault('ENGINE_UNAVAILABLE', '引擎进程意外退出').error : undefined);
    const claim = this.pending?.claim ?? this.failedStart?.claim;
    if (this.pending?.claim && !this.pending.accepted) {
      // 只有本句柄确认受理的投递才走下方退出补结算；单有预留不能证明已开轮。
      const delivery = this.pending;
      this.pending = undefined;
      this.holdDelivery(delivery);
    } else if (this.pending?.accepted) {
      const delivery = this.pending;
      const { turnId, item, batch = [] } = delivery;
      const messageIds = [item.messageId, ...batch.map((q) => q.messageId)];
      try {
        this.startTurn({ turnId, messageIds, startedAt: Date.now(), startedBy: 'message' }, Date.now());
      } catch {
        // 首步写库失败也要走 failedStart 收口，释放账号占用。
        if (this.writeConflict) {
          this.releaseConflictedDelivery();
          this.releaseDriver();
          this.stream.publish('closed', { ...data, resumable: true });
          this.checkWritable();
          return;
        }
        if (this.pending === delivery) this.failStart(delivery);
      }
    } else if (this.pending) {
      // 没收到 turn.start，prompt 也没有确认接收。失联本身不能充当交付回执。
      this.pending.trace?.observe('unconfirmed');
      const { item, queued, batch } = this.pending;
      this.pending = undefined;
      if (!queued && !batch) this.queue([item, ...this.current.queue]);
    }
    if (claim) this.finishClaim(claim);
    if (this.failedStart) {
      // 先隔离旧代回调，再通知观察者。保留原 inflight，不用 closed 撤掉旧提问。
      this.releaseDriver();
      this.publishPersisted(() => {
        if (this.current.background.length) this.stream.publish('background', { tasks: [] });
        if (this.saveFailedRequests()) this.stream.publish('status', { status: 'exited', error: this.current.error });
      });
      this.changed();
      return;
    }
    this.pendingExit = { data: { ...data, error }, hostClosing: this.hostClosing, staleSaved: false };
    this.releaseDriver();
    this.finishExit();
  }

  private saveExitRequests(hostClosing: boolean, requests = this.current.requests) {
    const next = { ...this.record };
    try {
      this.rememberRequests(next, hostClosing, requests);
    } catch (error) {
      if (!this.persistent || this.writeConflict) throw error;
      return false;
    }
    this.record.requests = next.requests;
    return true;
  }

  private finishExit() {
    const pending = this.pendingExit;
    if (!pending) return;
    const { data, hostClosing } = pending;
    const { error } = data;
    if (error && !pending.staleSaved) {
      // replacements 以旧卡对象为键，已 stale 的请求不能换引用或重复发布。
      const previous = this.current.requests;
      const requests = previous.map(r => r.stale ? r : { ...r, stale: true as const });
      if (!this.saveExitRequests(hostClosing, requests)) return;
      pending.staleSaved = true;
      const changed = requests.filter((r, i) => r !== previous[i]);
      this.publishPersisted(() => {
        for (const request of changed) this.stream.publish('request', request);
      });
    }
    this.end(error ? { outcome: 'error', error } : { outcome: 'interrupted' }, Date.now(), hostClosing);
    if (this.current.turn) return;
    if (!error && this.current.requests.some(r => !r.stale)) {
      if (!this.saveExitRequests(hostClosing)) return;
      this.closeRequests('closed', false);
    }
    if (this.current.background.length) this.stream.publish('background', { tasks: [] });
    this.pendingExit = undefined;
    const next = this.activeQueue[0];
    this.resuming = !error && !hostClosing && !this.stopping && !this.pendingStops && !this.engine.closing && !this.suspended
      && !!this.interruptedTurn && this.interruptedTurn === this.current.lastTurn?.turnId
      // 暂存到压缩之后的消息，宿主收到压缩失败后会放行。
      && !!next && !this.queueHeld && !this.unknown.size && (this.deliverable(next) || next.heldReason === 'compact');
    this.interruptedTurn = undefined;
    this.stream.publish('closed', { ...data, resumable: this.persistent });
    this.changed();
    if (this.resuming) this.resumeAfterInterrupt();
  }

  private resumeAfterInterrupt() {
    void this.serial(async () => {
      if (!this.resuming || this.pendingStops || this.engine.closing || this.suspended) return;
      if (!this.live) await this.start();
      this.resuming = false;
      this.wake();
    }).catch(e => {
      if (this.invalid || this.engine.closing) return;
      const { error } = asFault(e);
      // 没走到启动就失败时不会再有退出事件，补发一次，宿主才能收尾。
      if (this.resuming && !this.live) {
        this.resuming = false;
        this.stream.publish('closed', { reason: 'crashed', error, resumable: this.persistent });
      } else this.stream.publish('notice', { level: 'warn', message: error.message, code: error.code });
    }).finally(() => { this.resuming = false; });
  }

  private requireExitSaved() {
    if (this.pendingExit) throw fault('INTERNAL', '无法保存引擎退出状态，请修复存储后再继续');
  }

  private releaseDriver() {
    this.output = undefined;
    this.retireHub();
    this.hub = undefined;
    this.launchParent = undefined;
    this.refreshSpec();
    if (this.persistent) this.registry.mailbox.invalidateRecovery(this.sessionId);
    this.generation++;
    const startup = this.live ? undefined : this.startup;
    if (!startup) this.startup = undefined;
    if (this.replacements) {
      // 尚未有匹配回执。清掉离场代的候选，只保留原故障遗留且仍在的旧卡。
      const ids = new Set([...this.replacements.keys()].map(r => r.requestId));
      const held = this.current.requests.filter(r => r.stale && ids.has(r.requestId));
      this.replacements = held.length ? new Map(held.map(r => [r, undefined] as const)) : undefined;
    }
    this.live = undefined;
    this.activeResources = undefined;
    this.agentVersion = undefined;
    this.activeAssembly = undefined;
    this.capabilityEpoch = undefined;
    this.tools.clear();
    const leave = this.leave!;
    this.leave = undefined;
    leave(!!startup);
    startup?.attempt.cancel(fault('ENGINE_UNAVAILABLE', '引擎启动时退出'));
    if (this.persistent) {
      for (const { claim } of this.unsavedSteers.values()) this.finishClaim(claim);
      this.finishSteers();
    }
  }

  private receive(event: DriverEvent, fromDriver = true) {
    if (event.kind === 'exit') this.retireHub();
    if (this.writeConflict && event.kind !== 'exit') return;
    if (fromDriver && this.failedStart && event.kind !== 'exit') {
      const failed = this.failedStart;
      if (event.kind === 'turn.end') failed.active = false;
      if (event.kind === 'request' || event.kind === 'request.closed') {
        const id = event.data.requestId;
        if (!this.current.requests.some(r => r.requestId === id && !r.stale)) return;
        // 孤儿轮复用了编号，后续同号关闭不能证明属于原请求。结束后迟到的 cancelled
        // 也可能来自本轮清场，须等真实答复、驱动确认失效或实例退出。
        if (event.kind === 'request') failed.reused.add(id);
        else if (!failed.reused.has(id) && !failed.closed.has(id)) {
          if (!failed.active && event.data.reason === 'cancelled') failed.cancelled.add(id);
          else {
            failed.closed.set(id, { reason: event.data.reason, ts: event.ts });
            this.saveFailedRequests();
          }
        }
      }
      if (event.kind === 'background' && this.current.background.length) {
        const tasks = event.data.tasks.flatMap(t => {
          const old = this.current.background.find(task => task.taskId === t.taskId);
          return old ? [old.state === 'running' ? t : old] : [];
        });
        this.stream.publish('background', { tasks }, event.ts);
      }
      return;
    }
    if (event.kind === 'request' && event.data.kind !== 'question') return;
    if (event.kind === 'settings' && event.data.permissionMode !== undefined && event.data.permissionMode !== 'auto') return;
    const ts = 'ts' in event ? event.ts ?? Date.now() : Date.now();
    const id = this.sessionId;
    switch (event.kind) {
      case 'native': {
        const old = this.record.native;
        const changed = old && (old.id !== event.data.id || old.kind !== event.data.kind);
        this.writeBound(row => {
          this.store.save({ ...row, native: event.data });
          if (changed && this.persistent) this.store.receipts.lifecycle.isolate(id);
        });
        if (changed && this.output) this.outputSegment();
        this.record.native = event.data;
        return;
      }
      case 'exit': return this.exit(event.data);
      case 'turn.start': return this.startTurn(event.data, ts);
      case 'turn.end': return this.end(event.data, ts);
      case 'phase':
        if (this.persistent && !this.hostClosing && this.current.turn) {
          const before = !!this.current.phaseToolUseId || this.current.phase === 'tool-running';
          const running = !!event.data.toolUseId || event.data.phase === 'tool-running';
          if (before !== running) this.store.toolRunning(id, this.current.turn.turnId, running);
        }
        break;
      case 'compaction':
        if (event.data.phase === 'running') {
          if (!this.compaction.running(event.data.trigger, event.data.progressBytes, event.operationId)) return;
          this.output = undefined;
          if (this.compactBase === undefined || this.current.compaction?.phase === 'failed') {
            this.compactBase = this.current.context?.usedTokens ?? null;
          }
        } else {
          // 旧周期的终态不能结算新周期的用量，也不能撤掉它的计时器。
          if (!this.compaction.matches(event.data.trigger, event.operationId)) return;
          const base = this.compactBase;
          this.compactBase = undefined;
          const { phase } = event.data;
          let { data } = event;
          // 有的引擎没有新用量时会把压缩前的数值当成压缩后的上报。
          if (phase === 'done' && base != null && data.afterTokens === base) data = { ...data, afterTokens: null };
          if (this.current.turn) this.outputSegment();
          if (phase === 'done') this.isolateCompaction();
          if (this.compaction.terminal(data.trigger, event.operationId)) this.stream.publish('compaction', data, ts);
          // 超时后才到的完成不再对外报告，但用量确实变了。
          if (phase === 'done') this.settleCompaction(base, data.afterTokens);
          return;
        }
        break;
      case 'context': {
        this.contextResetAt = undefined;
        const prevSaved = this.record.lastContext;
        this.stream.publish('context', event.data, ts);
        // 回合内等结束时一起保存；空闲时报来的空值若未改变窗口/压缩线，不覆盖已保存用量。
        const windowChanged = !!prevSaved && (
          event.data.windowTokens !== prevSaved.windowTokens || event.data.compactAt !== prevSaved.compactAt
        );
        if (!this.current.turn && (event.data.usedTokens !== null || windowChanged)) this.saveContext();
        return;
      }
      case 'input.entered': return this.output?.enter(event.data.messageIds);
      case 'assistant.started': return this.output?.start(event.data.assistantId);
      case 'steer.consumed': {
        const pending = this.steering.get(event.data.messageId);
        if (pending && this.current.turn?.turnId === pending.turnId && (pending.outsideQueue || this.current.queue.some(q => q.messageId === pending.item.messageId))) {
          const { item, turnId, claim } = pending;
          pending.trace?.observe('steer.consumed');
          pending.consumed = true;
          this.steering.delete(item.messageId);
          let unsaved = false;
          if (claim) {
            try {
              this.saveSteer(turnId, item, claim);
            } catch {
              this.unsavedSteers.set(item.messageId, { turnId, item, claim });
              unsaved = true;
            }
          }
          this.publishPersisted(() => {
            try { this.publishConsumption(item, claim); }
            catch (error) {
              // 投影不是消费凭证；另一条输入损坏也不能撤销本次投递。
              this.queue(this.current.queue.filter(q => q.messageId !== item.messageId), true);
              if (error instanceof SyntaxError || error instanceof DamagedRecord) this.registry.mailbox.isolate(this.sessionId);
              else this.registry.options.log?.('warn', '插话消费后读取信箱失败');
            }
            this.delivered(item, 'next');
            if (unsaved) {
              this.stream.publish('notice', { level: 'warn', code: 'INTERNAL',
                message: '插话已发送，但保存失败，稍后将补存。' });
            }
          });
        }
        return;
      }
      case 'message':
        if ((event.data as { type?: string })?.type === 'cosyee_user') return;
        this.output?.message(event.data);
        if (this.persistent && this.engine.adapter.history === 'runtime' && this.current.turn) {
          this.store.frame(this.record, this.current.turn.turnId, event.data, ts);
        }
        break;
      case 'usage': {
        const raw = event.data;
        const supplied = typeof raw.turnId === 'string' ? raw.turnId : undefined;
        const explicit = supplied !== undefined && this.knownTurn(supplied) ? supplied : undefined;
        const target = explicit ?? (this.current.turn ?? this.current.lastTurn)?.turnId;
        let data = event.data;
        if (raw.turnId !== undefined && explicit === undefined) {
          const { turnId: _invalid, ...rest } = raw;
          data = rest;
        }
        if (target && this.persistent) this.store.usage(id, target, data);
        this.stream.publish('usage', data, ts, target);
        return;
      }
      case 'request':
        if (this.replacements && !this.current.turn) {
          const prior = this.current.requests.find(r => r.requestId === event.data.requestId);
          if (prior && this.replacements.has(prior)) {
            this.replacements.set(prior, { request: event.data, turnId: this.pending?.turnId });
            return;
          }
        }
        break;
      case 'request.closed': {
        const prior = this.current.requests.find(r => r.requestId === event.data.requestId);
        if (!prior) return;
        if (fromDriver && prior.stale) {
          if (this.replacements?.has(prior)) this.replacements.set(prior, undefined);
          return;
        }
        break;
      }
    }
    if (event.kind === 'request' || event.kind === 'request.closed') {
      this.publishPersisted(() => {
        this.stream.publish(event.kind, event.data, ts);
      }, () => this.rememberRequests());
    } else {
      this.stream.publish(event.kind, event.data, ts);
    }
  }

  // 保留 ready 依赖的对象身份；启动只负责 paths/native，其余字段取当前库值。
  private guardRecovery(r: RecordData, retain: boolean) {
    const { createdAt, kind, account, cwd, model } = structuredClone(r);
    const items = retain ? structuredClone(this.activeQueue) : [];
    const key = accountKey(account);
    const original = (row: RecordData) => row.sessionId === this.sessionId && !row.ephemeral
      && row.createdAt === createdAt && row.kind === kind;
    const matches = (row: RecordData) => row.cwd === cwd && row.model === model && isDeepStrictEqual(row.account, account);
    return () => {
      if (this.staleRecovery) return false;
      const saved = this.store.get(this.sessionId);
      const same = saved && this.registry.isCurrent(this) && this.record === r && original(r) && matches(r) && original(saved);
      if (!same || !matches(saved)
          || !isDeepStrictEqual(saved.native ?? null, JSON.parse(JSON.stringify(r.native ?? null)))
          || !isDeepStrictEqual(saved.requests ?? [], JSON.parse(JSON.stringify(r.requests ?? [])))) {
        const switched = same && accountKey(saved.account) !== key;
        const moved = same && saved.cwd !== cwd;
        const reason = switched ? '账号已在别处更换' : moved ? '工作目录已在别处更换' : '会话已变更';
        this.staleRecovery = (items.length && (switched || moved)
          ? `${reason}，这次消息没有发出，内容仍保留。` : `${reason}，自动恢复已暂停。`) + this.recoveryHint;
        if (items.length && (switched || moved)) {
          this.store.receipts.retainUnsent(this.sessionId, items, JSON.stringify([key, cwd]));
        }
        return false;
      }
      const keep = { account: r.account, requests: r.requests, paths: r.paths, native: r.native };
      for (const key of Object.keys(r) as (keyof RecordData)[]) if (!Object.hasOwn(saved, key)) delete r[key];
      Object.assign(r, saved, keep);
      return true;
    };
  }

  // 核对与认领共用事务；登记或提交失败时仍拒写，但不能让新句柄接管未标记的队列。
  private verifyRecovery(guard: () => boolean, accept?: () => void) {
    if (this.staleRecovery) return false;
    let valid = false;
    this.transaction(() => {
      valid = guard();
      if (valid) accept?.();
    });
    if (!valid) this.recoveryConflictCommitted = true;
    return valid;
  }

  private receiveRecovery(event: DriverEvent) {
    if (this.staleRecovery) {
      if (event.kind === 'exit') this.exit(event.data);
      return;
    }
    const guard = this.recoveryCheck;
    if (!guard || !['native', 'request', 'request.closed', 'exit', 'turn.start', 'turn.end', 'usage'].includes(event.kind)) {
      return this.receive(event);
    }
    try {
      this.verifyRecovery(guard, () => this.receive(event));
    } finally {
      if (event.kind === 'exit' && this.staleRecovery) this.exit(event.data);
    }
  }

  start(): Promise<DriverSession> {
    return this.startFor('normal');
  }

  /** 压缩记录、信箱及事件订阅仍归本会话；只有底层驱动换代。 */
  reloadAfterCompact(valid: () => boolean) {
    return this.serial(async () => {
      if (!valid() || this.busy || this.blockedDelivery() || this.current.requests.some(r => !r.stale) ||
          this.current.background.some(t => t.state === 'running')) throw fault('CONFLICT', '压缩后暂不能重建会话');
      await this.stop();
      if (!valid()) throw fault('CANCELLED', '压缩续接已失效');
      await this.start();
    });
  }

  async reload(): Promise<DriverSession> {
    await this.stop();
    return this.start();
  }

  async startSwitch(previous: RecordData, next: RecordData) {
    const change = { previous, committed: false };
    this.record = next;
    this.refreshSpec();
    try {
      await this.startFor('normal', true, change);
    } catch (error) {
      // 提交前只改过内存；提交后新驱动可能仍在运行，不能把旧账号写回。
      if (!change.committed && this.record === next) {
        this.record = previous;
        this.refreshSpec();
      }
      throw error;
    }
  }

  private startFor(purpose: 'normal', retain?: boolean, change?: { previous: RecordData; committed: boolean }): Promise<DriverSession>;
  private startFor(purpose: 'retry' | 'recovery', retain?: boolean): Promise<DriverSession | undefined>;
  private async startFor(purpose: 'normal' | 'retry' | 'recovery', retain = true,
      change?: { previous: RecordData; committed: boolean }): Promise<DriverSession | undefined> {
    if (this.suspended && purpose !== 'normal') return;
    this.checkStart();
    if (!this.live) {
      this.finishExit();
      this.requireExitSaved();
    }
    this.saveUnsavedSteers();
    if (this.failedStart) {
      this.confirmFailedStart();
      if (this.failedStart.unconfirmed.size) throw fault('INTERNAL', '无法保存交付凭据，请修复存储后再继续');
      const { reused } = this.failedStart;
      if (!this.saveFailedRequests()) throw fault('INTERNAL', REQUEST_SAVE_ERROR);
      if (this.current.requests.some(r => !r.stale && !reused.has(r.requestId))
          || this.current.background.some(t => t.state === 'running')) {
        throw fault('CONFLICT', '请先处理待答请求或等待后台任务结束');
      }
      if (this.live) {
        // 旧驱动还可能回报无轮号的帧，先等它真正退出再交给新一代。
        await this.stop();
        if (!this.saveFailedRequests()) throw fault('INTERNAL', REQUEST_SAVE_ERROR);
      }
      if (this.current.requests.length) {
        this.replacements = new Map(this.current.requests.filter(r => r.stale).map(r => [r, undefined] as const));
      }
      this.failedStart = undefined;
    }
    this.checkStart();
    const r = this.record;
    const placement = this.registry.placement;
    if (this.live) {
      if (this.restart && !this.busy && !this.unknown.size) {
        await this.stop();
        this.checkStart();
      } else {
        if (this.hubRunner && !this.hub?.valid()) throw fault('SESSION_CLOSED', '管家实例已退役');
        placement.check(r.account, this.target);
        return this.live;
      }
    }
    if (this.startup) throw fault('CONFLICT', '引擎正在启动');
    const guard = purpose === 'recovery' && this.persistent ? this.guardRecovery(r, retain) : undefined;
    const source = change?.previous ?? r;
    const expected = { ...source, account: { ...source.account } };
    const target = { ...r.account };
    let retryConflict: unknown;
    // 换号前的回调不能落在旧账号上。只在接管后按序折叠，启动失败则丢弃。
    let buffered: DriverEvent[] | undefined = change ? [] : undefined;
    this.recoveryCheck = guard;
    const generation = ++this.generation;
    const attempt = new StartAttempt();
    let hub: ReturnType<typeof hubAttempt> | undefined;
    const startup: Startup = { attempt, retry: purpose === 'retry' };
    this.startup = startup;
    const isCurrent = () => this.generation === generation && this.startup === startup;
    const check = () => {
      this.checkDelivery();
      if (!isCurrent()) throw fault('ENGINE_UNAVAILABLE', '引擎启动时退出');
      attempt.signal.throwIfAborted();
    };
    let settle!: () => void;
    let released: Promise<boolean> | undefined;
    let draining = false;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    const onCleanupError = (error: unknown) => {
      startup.cleanupError ??= asFault(error);
      settle();
      try { this.registry.options.log?.('warn', '引擎启动清理失败'); } catch { /* 保留原清理错误。 */ }
    };
    try {
      const leave = await this.registry.gate.enter(r.account, {
        label: '引擎会话', sessionId: this.sessionId, stop: async () => {
          if (!isCurrent()) {
            // 已报错的旧代只有在清理和退出均已确认后，重试才等本代实际归还。
            if (startup.cleanupError && attempt.failedStopsExited && released && await released) return;
            return this.checkCleanup(startup);
          }
          const stopped = this.serialStop(async () => {
            if (!isCurrent()) return;
            draining = true;
            await this.stop();
          }, 'drain');
          await Promise.race([settled, stopped]);
          await this.checkCleanup(startup);
        },
      }, attempt.signal);
      if (!isCurrent() || attempt.signal.aborted) {
        leave();
        settle();
        throw fault('CANCELLED', '引擎启动已取消');
      }
      this.leave = starting => {
        if (!starting) {
          leave();
          if (!draining) settle();
          return;
        }
        // 先隔离旧代，保留这次 enter 的归还函数。失败可先通知关闭方，不能代替真实退出。
        startup.releasing = settled;
        released = attempt.cleanupExited().then(exited => {
          if (!exited) return false;
          leave();
          if (this.startup === startup) this.startup = undefined;
          settle();
          return true;
        });
        void released.catch(onCleanupError);
        if (r.kind === 'oneshot') {
          const release = released;
          this.oneshotCleanup = (async () => {
            const [exited, returned] = await Promise.all([attempt.finishCleanup(), release]);
            if (startup.cleanupError) throw startup.cleanupError;
            if (!exited || !returned) throw fault('ENGINE_UNAVAILABLE', '单轮启动进程未确认退出');
          })();
          // 关闭可能晚于账号归还，保留原拒绝给 close，不覆盖 warm 的启动错误。
          void this.oneshotCleanup.catch(() => {});
        }
      };
      this.stream.publish('status', { status: 'starting' });
      let startedResources: ResolvedResources | undefined;
      let assembly: PolicyAssembly | undefined;
      const live = await attempt.run(async (emit) => {
        await this.engine.account(r.account);
        check();
        const { driver, account, paths } = await this.engine.launch(r.account, () => placement.driver(r.account));
        check();
        this.target = placement.check(r.account);
        this.paths = paths;
        this.launchStale = false;
        const request = { ...this.engine.request(r), paths, agentVersion: randomUUID() };
        if (this.hubRunner) {
          restrictHub(request.spec);
          hub = hubAttempt(this.hubRunner, this, generation, attempt.signal, () => {
            if (!isCurrent() || this.invalid || this.staleRecovery || this.stopping || this.pendingStops
              || !this.registry.isCurrent(this) || this.record !== r) return;
            return { sessionId: this.sessionId, accountId: r.account.accountId, driverGeneration: this.generation,
              driver: this.live, turnId: this.current.turn?.turnId };
          });
          this.hub = hub;
        }
        check();
        const { resources: snapshot, systemPrompt, mounts } = await resolveResources(this.registry.resources, request);
        check();
        const resources = this.bindAgentResources(snapshot, true, request.agentVersion);
        await placement.mount(r.account, mounts, r.cwd);
        check();
        const cwd = paths?.toGuest(r.cwd) ?? r.cwd;
        r.paths = paths ? [{ guest: cwd, host: r.cwd }, ...mounts.map(({ host, guest }) => ({ host, guest }))] : undefined;
        this.tools = new Set(resolvedTools(resources).map((t) => t.name));
        startedResources = resources;
        assembly = policyAssembly(request);
        placement.check(r.account, this.target);
        check();
        startup.startingRecovery = purpose === 'recovery';
        const baseParent = this.launchParent !== undefined ? this.launchParent : r.parent;
        const effectiveParent = this.launchSourceOverride && this.launchSourceOverride !== baseParent?.sessionId
          ? { ...baseParent, sessionId: this.launchSourceOverride }
          : baseParent;
        const startSpec = this.refreshSpec({ cwd, parent: effectiveParent });
        if (r.kind === 'chat' && this.persistent && !r.parent && !effectiveParent
            && startSpec.origin.accounting === 'main' && !startSpec.origin.task && !startSpec.origin.parent) {
          bindPiReminder(startSpec, this.store, this.sessionId, turn => this.generation === generation
            && !!this.live && !this.invalid && !this.stopping && this.registry.isCurrent(this)
            && this.owns(r.account) && this.current.turn?.turnId === turn && this.record.kind === 'chat'
            && !this.record.parent && this.persistent);
        }
        this.capabilityEpoch = resources.mcp.length ? randomUUID() : undefined;
        const launch: BoundStart = {
          ...(this.capabilityEpoch && {capabilityEpoch:this.capabilityEpoch}),
          sessionId: this.sessionId, account, cwd, model: r.model || undefined, effort: r.effort,
          parent: effectiveParent, resources, systemPrompt, native: r.native,
          spec: startSpec,
        };
        if (hub) {
          if (!hub.valid()) throw fault('SESSION_CLOSED', '管家启动已失效');
          launch[mainCalls] = hub.calls;
          launch[retireCalls] = hub.close;
        }
        return this.engine.launch(r.account, () => driver.start(launch, emit));
      }, guard ? event => this.receiveRecovery(event) : event => {
        if (!buffered) return this.receive(event);
        if (!change?.committed) {
          if (event.kind === 'exit') return attempt.cancel(fault('ENGINE_UNAVAILABLE', '引擎启动时退出'));
          if (buffered.length >= 256) return attempt.cancel(fault('INTERNAL', '启动事件过多'));
        }
        // 接管后到排空结束，exit 和同步重入也只能排在已有事件之后。
        try { buffered.push(structuredClone(event)); }
        catch {
          if (!change?.committed) return attempt.cancel(fault('INTERNAL', '启动事件无法复制'));
          buffered.push(event);
        }
      }, {
        isCurrent,
        holdFailedStops: true,
        commit: session => {
          if (guard) {
            check();
            this.verifyRecovery(guard, () => {
              if (session.native && r.native && (r.native.id !== session.native.id || r.native.kind !== session.native.kind)) {
                this.store.receipts.lifecycle.isolate(this.sessionId);
              }
              if (session.native) r.native = session.native;
              if (this.store.save(r) !== true) throw fault('INTERNAL', '恢复会话保存失败');
            });
          } else {
            this.checkWritable();
            const current = this.registry.isCurrent(this) && this.record === r && r.cwd === expected.cwd
              && r.createdAt === expected.createdAt && r.kind === expected.kind && r.sessionId === expected.sessionId
              && isDeepStrictEqual(r.account, target);
            const next = session.native ? { ...r, native: session.native } : r;
            const part = change ? 'switch' : session.native ? 'nativeStart' : 'start';
            const save = () => this.store.save(next, expected, part) === true;
            const changedNative = !change && expected.native && next.native
              && (expected.native.id !== next.native.id || expected.native.kind !== next.native.kind);
            const saveStart = () => changedNative ? this.store.transaction(() => {
              if (!save()) return false;
              this.store.receipts.lifecycle.isolate(this.sessionId);
              return true;
            }) : save();
            if (this.persistent && (!current || !saveStart())) {
              try {
                this.writeBound(() => {}, false, expected, r, !current);
              } catch (error) {
                if (purpose === 'retry' && this.writeConflict && this.recoveryConflictCommitted
                    && error instanceof EngineFault && error.code === 'SESSION_CLOSED') retryConflict = error;
                throw error;
              }
              throw fault('INTERNAL', '启动会话保存失败');
            }
            if (change) change.committed = true;
            if (session.native) r.native = session.native;
          }
          check();
          this.live = session;
          if (hub && !hub.commit(session)) {
            // 仍由 StartAttempt 独占清理；撤下 live，不能让 exit 将其视为已接管。
            if (this.live === session) this.live = undefined;
            hub.close();
            throw fault('SESSION_CLOSED', '管家启动授权未提交');
          }
          this.activeResources = startedResources;
          this.activeAssembly = assembly;
          this.restart = this.launchStale;
        },
        onCleanupError,
      });
      if (buffered) {
        // 已接管，不能因单条回调失败跳过真实退出，也不能让 StartAttempt 再清理一次。
        let failure: { error: unknown } | undefined;
        try {
          while (buffered.length && isCurrent()) {
            const events: DriverEvent[] = buffered;
            buffered = [];
            for (const event of events) {
              if (!isCurrent()) break;
              try { this.receive(event); }
              catch (error) { failure ??= { error }; }
            }
          }
        } finally { buffered = undefined; }
        if (failure) throw failure.error;
      }
      if (this.staleRecovery) return;
      check();
      if (!this.current.turn) this.stream.publish('status', { status: 'idle' });
      this.changed();
      // 提交后通知可能同步触发退出。只有投递前还会重核准入的调用方能按未投递处理。
      if (purpose !== 'normal' && !isCurrent()) return;
      check();
      return live;
    } catch (e) {
      hub?.close();
      if (isCurrent() && !this.live && this.leave) {
        if (change && !change.committed) {
          // 未接管的新驱动不能替旧账号收尾。仍由 cleanupExited 确认真正归还。
          this.releaseDriver();
          this.stream.publish('closed', { reason: 'crashed', error: asFault(e).error, resumable: this.persistent });
        } else this.exit({ reason: 'crashed', error: asFault(e).error });
      }
      if (retryConflict !== undefined && e === retryConflict) return;
      throw e;
    } finally {
      startup.startingRecovery = false;
      if (isCurrent() && !this.live) this.startup = undefined;
    }
  }

  warm() { return this.serial(async () => {
    await this.start();
    this.queueHeld = false;
    if (this.persistent) await this.registry.mailbox.resumeQueue(this.sessionId, this.enginePort());
    else await this.nextTemporary();
  }); }

  private message(item: EngineQueueItem): DriverMessage {
    const rendered = this.renderInput?.(item);
    if (rendered) {
      this.rendered.set(item, rendered);
      item = rendered.body;
      if (rendered.driverPrefix) item = { ...item, content: [{ type: 'text', text: rendered.driverPrefix }, ...item.content] };
    } else this.rendered.delete(item);
    const paths = this.paths;
    return { messageId: item.messageId, source: item.source ?? 'user',
      content: item.content.map((p) => paths && p.type !== 'text' && p.path
        ? { ...p, path: paths.toGuest(p.path) } : p) };
  }

  private prepared?: { live: DriverSession; item: EngineQueueItem; steerTurnId?: string };
  private readonly attemptedSteers = new Set<string>();

  private steerToken(live: DriverSession, turnId: string) {
    if (this.steerOwner?.live !== live || this.steerOwner.turnId !== turnId) {
      this.steerOwner = { live, turnId, token: randomUUID() };
    }
    return this.steerOwner.token;
  }

  prepareDelivery(item: EngineQueueItem, urgent = false, route: 'engine' | 'main' = 'engine'): Promise<
    { status: 'busy' } | { status: 'deferred'; error: string } | { status: 'ready'; reservation: { kind: 'prompt' }
      | { kind: 'steer'; steerOwner: string; steerTurnId: string } }> {
    // 原件不会随回合结束自动解锁；主会话需提示用户，显式重发仍由预留事务核对原绑定。
    if (!urgent && this.unsent?.has(item.messageId)) {
      return route === 'main'
        ? Promise.resolve({ status: 'deferred', error: '账号或目录已变更，请切回原绑定后重新发送或撤回' } as const)
        : Promise.resolve({ status: 'busy' } as const);
    }
    // 普通唤醒不授权裸引擎发送重开时的旧队列。串行前退让，不占用随后显式发送的准备窗口。
    const head = this.activeQueue[0];
    if (!urgent && route === 'engine' && head && this.loadedQueue.has(head)) {
      return Promise.resolve({ status: 'busy' } as const);
    }
    return this.serial(async () => {
      if (this.suspended || this.failedStart || this.blockedDelivery()) return { status: 'busy' };
      if (this.busy) {
        if (!urgent && item.mode === 'steer' && this.steerable && !this.attemptedSteers.has(item.messageId)) {
          const live = this.live!;
          const steerTurnId = this.current.turn!.turnId;
          this.prepared = { live, item, steerTurnId };
          return { status: 'ready', reservation: { kind: 'steer', steerOwner: this.steerToken(live, steerTurnId), steerTurnId } };
        }
        if (!urgent) return { status: 'busy' };
        this.revokeHubTurn();
        await this.live!.interrupt();
        if (this.busy) await this.stop();
      }
      const live = await this.start();
      this.checkDelivery();
      if (this.live !== live || this.busy) return { status: 'busy' };
      this.prepared = { live, item };
      return { status: 'ready', reservation: { kind: 'prompt' } };
    });
  }

  async deliverReserved(item: EngineQueueItem, claim: DeliveryClaim): Promise<
    { status: 'confirmed' } | { status: 'awaiting' } | { status: 'deferred'; error: string; cause?: unknown } | { status: 'unknown'; error: string }> {
    const prepared = this.prepared;
    if (!prepared || prepared.item !== item || this.live !== prepared.live || this.invalid
        || (claim.kind === 'steer' ? !prepared.steerTurnId || this.current.turn?.turnId !== prepared.steerTurnId || !this.steerable
          : this.busy || !!prepared.steerTurnId)) {
      return { status: 'deferred', error: '会话已变更' };
    }
    this.prepared = undefined;
    const queued = this.current.queue.find(q => q.messageId === item.messageId);
    if (queued && !isDeepStrictEqual(queued, item)) return { status: 'deferred', error: '队列已变更' };
    if (claim.kind === 'steer') {
      const target = queued ?? item;
      const turnId = prepared.steerTurnId!;
      this.attemptedSteers.add(item.messageId);
      let message: ReturnType<Session['message']>;
      try { this.checkDelivery(); message = this.message(target); }
      catch (error) { return deferredDelivery(error); }
      this.registry.mailbox.beginAttempt(claim.attempt);
      const trace = this.traces.begin('steer', this.generation, [message.messageId], this.activeAssembly);
      const pending = { turnId, item: target, claim, consumed: false, outsideQueue: !queued, trace };
      this.steering.set(item.messageId, pending);
      this.output?.offer(item.messageId);
      try {
        await prepared.live.steer!(message);
        trace.observe('unconfirmed'); // steer 返回不等于消费；等待 steer.consumed。
      } catch (error) {
        trace.observe(isNotSent(error) ? 'rejected' : 'unconfirmed');
        if (!pending.consumed && isNotSent(error) && this.steering.get(item.messageId) === pending) {
          this.steering.delete(item.messageId);
          this.output?.withdraw(item.messageId);
          this.finishClaim(claim);
          return deferredDelivery(error);
        }
        if (!pending.consumed) return { status: 'unknown', error: asFault(error).message };
      }
      return this.store.receipts.settledBy(this.sessionId, item.messageId, claim.attempt) ? { status: 'confirmed' } : { status: 'awaiting' };
    }
    try {
      // 即使会话早于受理打开、内存里还没有该项，原件也已由信箱落库。拒收只能释放预留。
      await this.deliver(prepared.live, queued ?? item, true, undefined, undefined, undefined, claim);
      return this.store.receipts.settledBy(this.sessionId, item.messageId, claim.attempt) ? { status: 'confirmed' } : { status: 'awaiting' };
    } catch (error) {
      if (this.store.receipts.settledBy(this.sessionId, item.messageId, claim.attempt)) return { status: 'confirmed' };
      if (!this.store.receipts.hasPending(this.sessionId, claim.attempt)) return deferredDelivery(error);
      return { status: 'unknown', error: asFault(error).message };
    }
  }

  private async prompt(item: EngineQueueItem, queued: boolean,
      recovery?: { live: DriverSession; batch?: EngineQueueItem[]; origin?: DeliveryOrigin },
      replyTo?: string, onUnconfirmed?: () => void): Promise<SendResult> {
    const live = recovery?.live ?? await this.start();
    this.checkDelivery();
    this.checkWritable();
    return this.deliver(live, item, queued, recovery, replyTo, onUnconfirmed);
  }

  private async deliver(live: DriverSession, item: EngineQueueItem, queued: boolean,
      recovery?: { live: DriverSession; batch?: EngineQueueItem[]; origin?: DeliveryOrigin },
      replyTo?: string, onUnconfirmed?: () => void, reserved?: DeliveryClaim): Promise<SendResult> {
    const batch = recovery?.batch;
    const turnId = reserved?.attempt ?? randomUUID();
    const origin = recovery?.origin;
    const delivery: Delivery = { turnId, item, queued, accepted: false, batch, replyTo,
      interrupted: origin?.kind === 'interrupted' ? origin.turnId : undefined };
    if (reserved) {
      delivery.claim = reserved;
      this.registry.mailbox.beginAttempt(reserved.attempt);
    } else if (this.persistent) throw fault('INTERNAL', '持久消息缺少信箱预留');
    this.pending = delivery;
    const unconfirmed = () => !delivery.accepted;
    try {
      let wake!: () => void;
      const ready = new Promise<void>(resolve => { wake = resolve; });
      const control: NonNullable<Session['prompting']> = { delivery, live, ready, wake };
      this.prompting = control;
      let received = false;
      try {
        const messages = [this.message(item)];
        if (batch) for (const q of batch) messages.push(this.message(q));
        delivery.trace = this.traces.begin('prompt', this.generation, messages.map(m => m.messageId), this.activeAssembly);
        await live.prompt({ turnId, messages });
        received = true;
        if (this.pending === delivery) delivery.trace.observe('prompt.resolve');
      } finally {
        if (received && this.pending === delivery) {
          // Receipt may precede turn.start. Keep the target, but release the serial lane.
          control.settled = true;
        } else {
          control.wake();
          // No subsequent prompt can overtake a dispatched driver interrupt.
          if (control.interrupt) await control.interrupt.catch(() => false);
          if (this.prompting === control) this.prompting = undefined;
        }
      }
      this.checkWritable();
      if (this.pending === delivery) delivery.accepted = true;
      else if (unconfirmed()) throw fault('TRANSPORT_LOST', '消息尚未确认交付');
    } catch (e) {
      delivery.trace?.observe('unconfirmed');
      this.checkWritable();
      if (this.pending === delivery) {
        const { claim } = delivery;
        if (!claim) {
          this.pending = undefined;
          if (this.live === live && rejectedBeforeReceipt(e)) delivery.trace?.observe('rejected');
        } else if (!delivery.reported && !delivery.accepted && this.live === live && rejectedBeforeReceipt(e)) {
          const released = this.store.transaction(() => {
            if (!this.store.receipts.release(claim)) return false;
            if (!queued && batch === undefined) this.store.reject(this.sessionId, item.messageId);
            return true;
          });
          if (released) {
            delivery.trace?.observe('rejected');
            this.finishClaim(claim);
            this.pending = undefined;
          }
        }
        if (claim && this.pending === delivery && unconfirmed()) {
          this.holdDelivery(delivery);
          this.stream.publish('notice', { level: 'warn', code: asFault(e).code,
            message: '无法确认消息是否已送达，后续消息已暂停发送。请等待回执，或关闭会话后选择整组重发或放弃。' });
          onUnconfirmed?.();
        }
        throw e;
      }
      if (unconfirmed()) throw e;
      // 已有 turn.start 是明确的交付证明，不能因迟到的失败而重发。
      // 已交付且新实例仍持有同号待答，迟到的拒绝不能代替它的关闭或结束回执。
      if (this.current.turn?.turnId === turnId && !delivery.replacements?.some(r => this.current.requests.includes(r))) {
        this.end({ outcome: 'error', error: asFault(e).error });
      }
    }
    return { state: 'started', turnId };
  }

  private wake() {
    if (this.restart) {
      void this.serial(async () => { await this.start(); this.wake(); }).catch(e => this.warnDelivery(e));
    } else if (this.persistent) this.registry.mailbox.wakeHead(this.sessionId);
    else if (this.current.queue.length) void this.serial(() => this.nextTemporary()).catch(e => this.warnDelivery(e));
  }

  private async nextTemporary() {
    const head = this.current.queue[0];
    if (head && !this.busy && !this.suspended && this.live && this.deliverable(head)) await this.prompt(head, true);
  }

  private warnDelivery(e: unknown) {
    if (!this.invalid && !this.engine.closing) {
      this.stream.publish('notice', { level: 'warn', message: asFault(e).message, code: asFault(e).code });
    }
  }

  private enginePort(replyTo?: string, onlyTurn?: EngineEventMap['turn.start']): EnginePort {
    const { record, registry, sessionId } = this;
    const binding = JSON.stringify([accountKey(record.account), record.cwd]);
    const valid = () => registry.isCurrent(this) && record === this.record && !this.suspended && !this.unknown.size && !this.failedStart
      && binding === JSON.stringify([accountKey(record.account), record.cwd]);
    return {
      binding, valid,
      write: work => {
        this.checkWritable();
        const matched = this.store.transaction(() => {
          if (record !== this.record || !registry.isCurrent(this) || !this.store.matchesSession(record)) return false;
          work();
          return true;
        });
        if (!matched) this.writeBound(() => {}, false, record, record, true);
      },
      serial: work => this.serial(work), warn: e => this.warnDelivery(e),
      prepare: async (item, urgent) => {
        if (!valid()) return;
        if (this.busy && !urgent) {
          const live = this.live;
          const turn = this.current.turn;
          if (!live || !turn || item.mode !== 'steer' || !this.steerable || this.attemptedSteers.has(item.messageId)
              || (onlyTurn && turn !== onlyTurn)) return;
          const turnId = turn.turnId;
          return {
            steer: { steerOwner: this.steerToken(live, turnId), steerTurnId: turnId },
            ready: () => valid() && this.live === live && this.current.turn === turn && this.steerable,
            deliver: claim => this.steer(live, turnId, item, !!onlyTurn, claim),
          };
        }
        if (this.busy) {
          this.revokeHubTurn();
          await this.live!.interrupt();
          if (this.busy) await this.stop();
        }
        const live = await this.start();
        this.checkDelivery();
        this.checkWritable();
        let warned = false;
        return {
          ready: () => {
            this.checkDelivery();
            this.checkWritable();
            return valid() && this.live === live && !this.busy;
          },
          deliver: async (claim, direct) => {
            try { return await this.deliver(live, item, !direct, undefined, direct ? replyTo : undefined, () => { warned = true; }, claim); }
            catch (e) {
              if (warned && !direct) return { state: 'queued' };
              throw e;
            }
          },
        };
      },
    };
  }

  // 第二个参数仅供本机到期重试使用，不进入 EngineSession 或 Link。
  send(input: EngineMessage, ready: () => boolean): Promise<SendResult | undefined>;
  send(input: EngineMessage): Promise<SendResult>;
  send(input: EngineMessage, ready?: () => boolean) {
    const token = retryReceipt(input);
    if (!ready) return this.serial(() => this.submit(input, undefined, token));
    const { generation, record } = this;
    const account = accountKey(record.account);
    const { cwd, requests } = record;
    const { queue, lastTurn } = this.current;
    const valid = (live?: DriverSession) => !this.failedStart && !this.busy && !this.invalid && !this.engine.closing
      && (live ? this.live === live : this.generation === generation) && this.registry.isCurrent(this)
      && this.record === record && accountKey(record.account) === account && record.cwd === cwd
      && record.requests === requests && this.current.queue === queue && this.current.lastTurn === lastTurn;
    return this.serial(async () => {
      const item: EngineQueueItem = { ...input, source: 'system', mode: 'queue', at: Date.now() };
      const origin: DeliveryOrigin = token === undefined ? { kind: 'system' } : { kind: 'retry', token };
      const authorized = (live?: DriverSession) => !this.unsent?.has(input.messageId) && valid(live)
        && ready() && valid(live) && !this.unknown.size && (!live || !this.blockedDelivery());
      if (!this.persistent) {
        if (!authorized()) return;
        const live = await this.startFor('retry');
        if (live && authorized(live)) return this.prompt(item, false, { live, batch: [], origin });
        return;
      }
      return this.registry.mailbox.deliverSystemHead(this.sessionId, item, {
        ready: authorized, binding: JSON.stringify([account, cwd]), origin,
        prepare: () => this.prepareSystem(item, 'retry'),
        deliverReserved: (live, claim) => this.deliver(live, item, false, { live, batch: [], origin }, undefined, undefined, claim),
      });
    });
  }

  private async prepareSystem(item: EngineQueueItem, kind: 'retry' | 'recovery') {
    const live = await this.startFor(kind);
    if (!live) return;
    this.checkDelivery();
    this.checkWritable();
    if (this.live === live) return live;
  }

  /** 只在当前回合内有意义的插话，没发出就拒收，不留到下一轮 */
  sendSteer(input: EngineMessage, owner?: 'compact') {
    const turn = this.current.turn;
    return this.serial(async () => {
      if (!turn || turn !== this.current.turn || !this.steerable) throw fault('CONFLICT', '回合已结束');
      return this.submit({ ...input, mode: 'steer' }, undefined, undefined, turn, owner);
    });
  }

  private recoveryGuard(allowed: () => boolean, interrupted: string) {
    const { record, generation } = this;
    const account = accountKey(record.account);
    const { cwd, requests } = record;
    const { queue, lastTurn } = this.current;
    // allowed 可同步触发宿主通知。返回后重核驱动、绑定、整队和旧回合。
    return (live?: DriverSession) => allowed() && (live ? this.live === live : this.generation === generation)
      && this.registry.isCurrent(this) && this.record === record
      && accountKey(this.record.account) === account && this.record.cwd === cwd
      && this.current.queue === queue && this.current.lastTurn === lastTurn && this.recoverable(this.activeQueue)
      && !this.busy && !this.current.requests.length && this.record.requests === requests
      && this.current.compaction?.phase !== 'running' && !this.current.background.some(t => t.state === 'running')
      && !this.failedStart && this.store.hasInflight(this.sessionId, interrupted)
      && !this.blockedDelivery();
  }

  private async recover(ready: (live: DriverSession) => boolean, deliver: (live: DriverSession) => Promise<void>, retain = true) {
    try {
      const live = await this.startFor('recovery', retain);
      if (!live) return;
      const allowed = ready(live);
      // idle、changed 和宿主准入均可同步重入。最后一次复核与投递之间不让出执行权。
      if (this.recoveryCheck && !this.verifyRecovery(this.recoveryCheck)) return;
      this.recoveryCheck = undefined;
      if (allowed) await deliver(live);
    } finally {
      await this.finishRecovery();
    }
  }

  private async finishRecovery() {
    this.recoveryCheck = undefined;
    if (this.staleRecovery) {
      try {
        this.stream.publish('notice', { level: 'warn', message: this.staleRecovery });
      } finally {
        if (this.live) await this.stop();
      }
    }
  }

  /** 本机启动恢复专用。和用户发送串行，拉起驱动后再核对旧回合、请求与宿主状态。 */
  resumeInterrupted(turnId: string, text: string, allowed: () => boolean, separateTail = false) {
    const ready = this.recoveryGuard(allowed, turnId);
    return this.serial(async () => {
      const item: EngineQueueItem = { messageId: randomUUID(), source: 'system', mode: 'queue', at: Date.now(),
        content: [{ type: 'text', text }] };
      const origin: DeliveryOrigin = { kind: 'interrupted', turnId };
      try {
        return await this.registry.mailbox.deliverSystemHead<DriverSession, SendResult>(this.sessionId, item, {
          binding: JSON.stringify([accountKey(this.record.account), this.record.cwd]), origin, separateTail,
          ready: live => {
            const allowed = ready(live);
            if (live && this.recoveryCheck && !this.verifyRecovery(this.recoveryCheck)) return false;
            this.recoveryCheck = undefined;
            return allowed;
          },
          prepare: () => { this.queueHeld = true; return this.prepareSystem(item, 'recovery'); },
          deliverReserved: (live, claim, batch) => this.deliver(live, item, false, { live, batch, origin }, undefined, undefined, claim),
        });
      } finally {
        await this.finishRecovery();
      }
    });
  }

  /** 消息已入队或已投递，同号再发不会重复执行 */
  accepted(id: string): boolean {
    return this.activeQueue.some(item => item.messageId === id)
      || (this.persistent ? this.store.seen(this.sessionId, id) : this.temporaryIds.has(id));
  }

  private async submit(input: EngineMessage, replyTo?: string, token?: string, onlyTurn?: EngineEventMap['turn.start'], owner?: 'compact'): Promise<SendResult> {
    const steerOnly = !!onlyTurn;
    const id = input.messageId;
    if (!id || !input.content?.length || (input.mode && !['queue', 'steer', 'now'].includes(input.mode))) {
      throw fault('INVALID_ARGUMENT', '消息参数无效');
    }
    if (this.failedStart?.unconfirmed.has(id) || this.unknown.has(id) || this.pending?.item.messageId === id
        || (this.persistent ? this.store.seen(this.sessionId, id) : this.temporaryIds.has(id))) return { state: 'duplicate' };
    this.checkDelivery();
    if (this.live) this.registry.placement.check(this.record.account, this.target);
    if (input.mode === 'steer') supported(this.engine.has('steer'));
    if (input.content.some((part) => part.type === 'image')) supported(this.engine.has('images'));
    if (this.failedStart) await this.start();
    const item = structuredClone({ ...input, mode: input.mode ?? 'queue', at: Date.now() });
    if (this.persistent) return this.registry.mailbox.submit(this.sessionId, item, this.enginePort(replyTo, onlyTurn), owner ?? steerOnly, token);
    const live = await this.start();
    this.checkDelivery();
    this.temporaryIds.add(id);
    if (!this.busy && !this.activeQueue.length) {
      try {
        // 无 ready 的本机回退仍走普通输入路径，不能凭 source 或客户端字段获得系统头资格。
        const recovery = live && token !== undefined ? { live, origin: { kind: 'retry' as const, token } } : undefined;
        return await this.prompt(item, false, recovery, replyTo);
      }
      catch (e) {
        if (!this.persistent && !this.current.queue.includes(item)) this.temporaryIds.delete(id);
        throw e;
      }
    }
    if (!steerOnly) this.queue([...this.current.queue, item], false);
    if (item.mode === 'now') return this.urgent(item);
    if (item.mode === 'steer' && this.current.turn) return this.steer(live, this.current.turn.turnId, item, steerOnly);
    this.wake();
    return { state: 'queued' };
  }

  private async steer(live: DriverSession, turnId: string, item: EngineQueueItem, steerOnly: boolean, claim?: DeliveryClaim): Promise<SendResult> {
      const id = item.messageId;
      supported(live.steer);
      const message = this.message(item);
      if (claim) {
        this.attemptedSteers.add(id);
        this.registry.mailbox.beginAttempt(claim.attempt);
      }
      const pending = { turnId, item, claim, consumed: false, outsideQueue: steerOnly, trace: undefined as ReceiptAttempt | undefined };
      this.steering.set(id, pending);
      try {
        this.checkDelivery();
        pending.trace = this.traces.begin('steer', this.generation, [message.messageId], this.activeAssembly);
        this.output?.offer(id);
        await live.steer(message);
        pending.trace.observe('unconfirmed');
      } catch (e) {
        pending.trace?.observe(isNotSent(e) ? 'rejected' : 'unconfirmed');
        // steer 拒绝不证明未读，除非驱动标明还没发出；同步消费则优先于迟到的拒绝。
        if (claim) {
          const drop = steerOnly || asFault(e).code !== 'CONFLICT';
          if (!pending.consumed && isNotSent(e) && this.returnSteer(pending, drop)) {
            if (drop) throw e;
            // 回合正在收尾或压缩，留到下一轮发。
            this.wake();
            return { state: 'queued' };
          }
          if (!pending.consumed) throw e;
        } else if (this.steering.delete(id)) {
          this.queue(this.current.queue.filter((q) => q !== item));
          this.temporaryIds.delete(id);
          throw e;
        }
      }
      return { state: 'steered', turnId };
  }

  /** 插话确定没有发出。解除占用，放回队列或整条拒收 */
  private returnSteer({ item, claim }: { item: EngineQueueItem; claim?: DeliveryClaim }, drop: boolean) {
    const id = item.messageId;
    // 等待期间回合可能已经结束，消息已按未确认扣住。
    const held = this.unknown.get(id);
    if (!claim || this.invalid || (held ? held.attempt !== claim.attempt : this.steering.get(id)?.claim !== claim)) return false;
    this.checkWritable();
    this.store.transaction(() => {
      if (!this.store.receipts.release(claim)) throw fault('CONFLICT', '插话占用已变更');
      if (drop) this.store.reject(this.sessionId, id);
    });
    this.finishClaim(claim);
    this.steering.delete(id);
    if (!held) this.output?.withdraw(id);
    if (drop) this.attemptedSteers.delete(id);
    this.refreshQueue();
    return true;
  }

  private async retract(id: string) {
    const pending = this.steering.get(id);
    if (!pending) return true;
    if (!await this.live?.retract?.(id) || this.steering.get(id) !== pending) return false;
    pending.trace?.observe('unconfirmed');
    this.steering.delete(id);
    this.output?.withdraw(id);
    const { claim, item, turnId } = pending;
    if (!claim) return true;
    let released = false;
    try {
      released = this.store.receipts.release(claim);
      return released;
    } finally {
      this.finishClaim(claim);
      if (!released) this.holdDelivery({ claim, item, turnId, queued: true, accepted: false });
    }
  }

  private submitting(id: string) {
    return this.pending?.item.messageId === id || this.pending?.batch?.some((item) => item.messageId === id);
  }

  unqueue(id: string) {
    const control = this.prompting;
    // Queue heads and replay batches are protected by submitting(). Their removal
    // must return false without waiting for a turn that might never start.
    if (control && !control.delivery.queued && control.delivery.item.messageId === id) {
      // This attempt has entered the driver. Wait for its start or settlement, never
      // remove a protected item. The caller checks the message on the published turn.
      return control.ready.then(() => {
        this.check();
        this.checkWritable();
        return false;
      });
    }
    return this.serial(async () => {
      if (this.submitting(id) || this.unknown.has(id) || this.unsent?.has(id)) return false;
      const { queue } = this.current;
      const item = queue.find(q => q.messageId === id);
      if (!item || (!this.steering.has(id) && this.persistent && this.store.receipts.protectedId(this.sessionId, id))
          || !await this.retract(id)) return false;
      // 等待撤回期间同号暂扣可能已被替换，不能撤去新对象。
      if (queue !== this.current.queue && !this.current.queue.includes(item)) return false;
      if (this.persistent) return (await this.registry.mailbox.cancel(this.sessionId, id, 'stop')).ok;
      this.queue(this.current.queue.filter(q => q !== item));
      return true;
    });
  }

  private checkUrgent(item: EngineQueueItem, retracting = false) {
    if (!retracting && (this.blockedDelivery() || (this.persistent && this.store.receipts.protectedId(this.sessionId, item.messageId)))) {
      throw fault('CONFLICT', '消息暂扣中');
    }
    if (!this.hasBlocked) return;
    for (const entry of this.current.queue) {
      if (entry !== item && this.unsent?.has(entry.messageId)) continue;
      if (!this.deliverable(entry)) throw fault('CONFLICT', '消息暂扣中');
      if (entry === item) return;
    }
  }

  private async urgent(item: EngineQueueItem) {
    this.checkUrgent(item, this.steering.has(item.messageId));
    if (!await this.retract(item.messageId)) throw fault('CONFLICT', '插话已交付');
    this.checkUrgent(item);
    if (this.persistent) return this.registry.mailbox.sendQueued(this.sessionId, item.messageId, this.enginePort());
    if (this.busy) {
      this.revokeHubTurn();
      await this.live!.interrupt();
      if (this.busy) await this.stop();
    }
    return this.prompt(item, true);
  }

  private async resendUnsent(item: EngineQueueItem, digest: string) {
    const { record, sessionId } = this;
    const matches = (row?: RecordData) => !!row?.account && !!row.cwd
      && bindingDigest(JSON.stringify([accountKey(row.account), row.cwd])) === digest;
    const check = () => {
      this.checkWritable();
      if (!this.registry.isCurrent(this) || this.record !== record || !matches(record) || !matches(this.store.get(sessionId))) {
        throw fault('CONFLICT', '消息未发出，请切回原账号、引擎、机器和工作目录后重发');
      }
      if (this.busy || this.unsent?.get(item.messageId) !== digest || !this.current.queue.includes(item) || !this.deliverable(item)) {
        throw fault('CONFLICT', '消息暂扣中或队列已变更');
      }
      this.checkUrgent(item);
    };
    check();
    // 冷启动仍须防止覆盖另一连接的绑定，但显式重发不能给旁项补标记。
    let result: SendResult | undefined;
    await this.recover(() => true, async live => {
      check();
      result = await this.registry.mailbox.sendQueued(sessionId, item.messageId, this.enginePort());
    }, false);
    if (!result) throw fault('CONFLICT', '会话已变更，消息未发出');
    return result;
  }

  sendNow(id: string) {
    const digest = this.unsent?.get(id);
    const original = digest !== undefined ? this.current.queue.find(q => q.messageId === id) : undefined;
    return this.serial(async () => {
      const item = this.current.queue.find((q) => q.messageId === id);
      if (item && !this.deliverable(item)) throw fault('CONFLICT', '消息暂扣中');
      if (!item || this.submitting(id)) throw fault('INVALID_ARGUMENT', '消息不在队列中');
      if (digest !== undefined) {
        if (item !== original) throw fault('CONFLICT', '队列已变更');
        return this.resendUnsent(item, digest);
      }
      return this.urgent(item);
    });
  }

  /** 换号或重启前停下当前回合。执行标记留在库里，之后凭它续跑 */
  suspend(): Promise<boolean> {
    // 在发出中断前锁住旧回合；连续中断或驱动退出都不能解除暂停。
    this.suspended ??= this.current.turn?.turnId ?? this.prompting?.delivery.turnId;
    // 两轮之间没有回合可锁，暂扣的消息不再自动续发。
    if (this.persistent) this.registry.mailbox.invalidateRecovery(this.sessionId);
    return this.interrupt();
  }

  /** 不用续跑了，停下的回合按普通中断收尾 */
  unsuspend() {
    const id = this.suspended;
    this.suspended = undefined;
    if (id && this.persistent && this.current.turn?.turnId !== id) this.store.finishInflight(this.sessionId, id);
  }

  private revokeHubTurn(target?: string) {
    if (!this.hub) return;
    if (target === undefined || this.current.turn?.turnId === target) this.hub.end();
    const mark = (delivery?: Delivery) => {
      if (delivery && (target === undefined || delivery.turnId === target)) delivery.hubCancelled = true;
    };
    mark(this.pending);
    mark(this.prompting?.delivery);
  }

  private retireHub() {
    this.revokeHubTurn();
    this.hub?.close();
  }

  interrupt(o?: { turnId?: string; fastCancel?: boolean }, accepted?: ReturnType<NonNullable<typeof cancelRequest>>): Promise<boolean> {
    const turnId = o?.turnId ?? this.prompting?.delivery.turnId ?? this.current.turn?.turnId ?? this.pending?.turnId;
    const accept = accepted ?? cancelRequest?.(turnId ? { turnId } : undefined);
    if (!turnId && !this.live && this.startup?.retry) {
      this.startup.attempt.cancel();
      return Promise.resolve(true);
    }
    // 在串行队列、ready 和驱动中断回执之前撤权；未开轮的交付也不能迟到补签。
    if (turnId) this.revokeHubTurn(turnId);
    const driverOpts = o?.fastCancel ? { fastCancel: true } : undefined;
    const control = this.prompting;
    if (control) {
      const target = control.delivery.turnId;
      if (o?.turnId !== undefined && o.turnId !== target) return Promise.resolve(false);
      // Install the promise before dispatch so concurrent and reentrant stops share it.
      return control.interrupt ??= control.ready.then(async () => {
        this.check();
        this.checkWritable();
        if (this.live !== control.live || this.current.turn?.turnId !== target) return false;
        if (control.settled) return this.interrupt({ turnId: target, ...driverOpts }, accept);
        if (this.prompting !== control) return false;
        this.interruptedTurn = target;
        this.revokeHubTurn(target);
        try { await control.live.interrupt(driverOpts); } catch (error) { throw asFault(error); }
        accept?.(this, target);
        return true;
      });
    }
    const requested = o?.turnId ?? this.current.turn?.turnId ?? this.pending?.turnId;
    return this.serial(async () => {
      const id = this.current.turn?.turnId ?? this.pending?.turnId;
      if (!id || !this.live || id !== requested) return false;
      this.interruptedTurn = id;
      this.revokeHubTurn(id);
      await this.live.interrupt(driverOpts);
      accept?.(this, id);
      return true;
    });
  }

  reply(requestId: string, reply: EngineReply) {
    // 排入串行链时绑定旧卡，不能让在前的新投递把同编号答复交给另一实例。
    const owner = this.failedStart;
    const previous = this.current.requests.find(r => r.requestId === requestId);
    return this.serial(async () => {
      // 在保存失败启动的请求、格式化续接文本或调用驱动前拒绝；串行等待期间编号可能复用。
      if (reply.kind !== 'answer' && reply.kind !== 'skip') {
        return { ok: false, reason: 'invalid' };
      }
      if (previous && (owner || previous.stale)
          && (owner !== this.failedStart || !this.current.requests.includes(previous))) return { ok: false, reason: 'stale' };
      if (this.failedStart && !this.saveFailedRequests()) return { ok: false, reason: 'invalid' };
      const r = this.current.requests.find((r) => r.requestId === requestId);
      if (!r) return { ok: false, reason: 'stale' };
      if (r.kind !== 'question') return { ok: false, reason: 'invalid' };
      if (r.stale || this.failedStart?.reused.has(requestId)) {
        const text = formatCardReply(reply);
        const result = await this.submit({
          messageId: 'reply-' + requestId, content: [{ type: 'text', text }], meta: { requestId },
        }, requestId);
        if (result.state === 'duplicate' || (result.turnId && this.failedStart?.turnId === result.turnId)) {
          return { ok: false, reason: 'invalid' };
        }
        // 直接投递由匹配的开轮回执关闭，不能抢在回执之前或误关同编号的新请求。
        if (result.state === 'started' || !this.current.requests.includes(r)) return { ok: true };
      } else {
        this.checkDelivery();
        const result = await this.live?.reply(requestId, reply);
        const failed = this.failedStart;
        if (failed && result) {
          // reply 有时只返回结果，有时先同步发出 request.closed。
          const gone = result.reason === 'stale' && this.live && !failed.reused.has(requestId);
          if ((result.ok || gone) && !failed.closed.has(requestId)
              && this.current.requests.some(item => item.requestId === requestId)) {
            const reason = result.ok ? 'answered' : failed.cancelled.has(requestId) ? 'cancelled' : 'closed';
            failed.closed.set(requestId, { reason });
            this.saveFailedRequests();
          }
          return result;
        }
        if (!result?.ok) return result ?? { ok: false, reason: 'stale' };
        // 真实关闭后驱动可能立即复用编号，不能再给新卡补发 answered。
        if (!this.current.requests.includes(r)) return result;
      }
      this.receive({ kind: 'request.closed', data: { requestId, reason: 'answered' } }, false);
      return { ok: true };
    });
  }

  /** 仅供已获授权的当前会话句柄点查；不打开会话、不查询原生历史。 */
  receiptTrace(messageId: string) {
    if (!validTraceId(messageId) || this.invalid || !this.registry.isCurrent(this)) return undefined;
    const current = this.traces.read(messageId);
    if (current || !this.persistent) return current;
    const turn = this.store.turnOfMessage(this.sessionId, messageId);
    if (turn?.messageIds.includes(messageId)) return historyReceipt('prompt');
    if (turn?.consumedSteerIds?.includes(messageId)) return historyReceipt('steer');
    return undefined;
  }

  async history(q: HistoryQuery = {}) {
    this.check();
    if (!this.persistent) return { version: '', entries: [] };
    const adapter = this.engine.adapter;
    if (adapter.history === 'native' && this.record.native) {
      supported(adapter.nativeHistory);
      const page = await adapter.nativeHistory.page(this.record.native, this.record.cwd, q);
      return this.mergeNativeMeta(page);
    }
    return this.store.page(this.sessionId, q);
  }

  private mergeNativeMeta(page: HistoryPage) {
    if (!page.entries?.length) return page;
    const ids = new Set<string>();
    for (const entry of page.entries) {
      const id = nativeUserId(entry);
      if (id) ids.add(id);
    }
    if (!ids.size) return page;
    const metas = this.store.messageMetas(this.sessionId, [...ids]);
    if (!metas.size) return page;
    return { ...page, entries: page.entries.map((entry) => {
      const id = nativeUserId(entry);
      const meta = id === undefined ? undefined : metas.get(id);
      if (meta === undefined) return entry;
      const row = { ...(entry as Record<string, unknown>), meta } as Record<string, unknown>;
      // 仅还原宿主标记的压缩插话，不按文案匹配，也不改驱动的历史缓存。
      if (meta?.compactDisplayOriginal !== true || typeof meta.displayText !== 'string') return row;
      const text = meta.displayText;
      const attachment = row.attachment as Record<string, unknown> | undefined;
      if (attachment?.type === 'queued_command') return { ...row, attachment: { ...attachment, prompt: text } };
      const message = row.message as Record<string, unknown> | undefined;
      if (row.type !== 'user' || !message) return row;
      const content = message.content;
      if (typeof content === 'string') return { ...row, message: { ...message, content: text } };
      if (!Array.isArray(content) || !content.some(block => block?.type === 'text')) return row;
      const first = content.findIndex(block => block?.type === 'text');
      return { ...row, message: { ...message, content: content.flatMap((block, i) =>
        i === first ? [{ type: 'text', text }] : block?.type === 'text' ? [] : [block]) } };
    }) };
  }

  async toolDetail(id: string) {
    this.check();
    const { native, cwd } = this.record;
    const adapter = this.engine.adapter;
    if (!this.persistent) return null;
    if (adapter.history === 'native' && native) {
      supported(adapter.nativeHistory);
      return adapter.nativeHistory.toolDetail(native, cwd, id);
    }
    return this.store.detail(this.sessionId, id);
  }

  /** 引擎重启后还没有新的上报时，用上次保存的占用 */
  async context() {
    this.check();
    const live = await this.live?.context?.();
    const reset = this.contextResetAt;
    return live && (reset === undefined || live.asOf > reset) ? live : this.current.context;
  }

  /** 未完成的压缩记录，跟着会话落盘 */
  get compactionRecord(): unknown {
    return this.persistent ? this.store.readCompaction(this.sessionId) : this.temporaryCompaction;
  }
  saveCompaction(record: unknown) {
    if (this.persistent) this.store.writeCompaction(this.sessionId, record);
    else this.temporaryCompaction = record ?? undefined;
  }
  /** 引擎自己的历史里，since 之后是否已压缩完成 */
  async compactedAfter(since: number): Promise<boolean> {
    const { native, cwd, account } = this.record;
    const generation = this.generation;
    const done = !!native && await this.engine.adapter.compactedAfter?.({ native, accountId: account.accountId, cwd, since }) === true;
    if (done && generation === this.generation && native === this.record.native && !this.current.turn) this.isolateCompaction();
    const { context } = this.current;
    // 完成事件丢在上次退出里，保存的仍是压缩前的用量。
    if (done && context && context.usedTokens !== null && context.asOf < since) {
      this.resetContext();
      this.saveContext();
    }
    return done;
  }
  /** 每次读取当前驱动租约，不能把曾经独占的 PID 当作现在仍然独占。 */
  processInfo() { return this.live?.processInfo?.() ?? null; }

  syncParent(next: SessionParent, fallback?: SessionParent): Promise<boolean> {
    return this.serial(async () => {
      this.check();
      if (this.record.parent?.sessionId) return false;
      const target = structuredClone(next);
      try {
        this.saveConfiguration(this.record, saved => { saved.parent = target; });
        this.record.parent = target;
        this.launchParent = undefined;
        this.refreshSpec();
        this.changed();
        return true;
      } catch {
        this.launchParent = fallback !== undefined ? structuredClone(fallback) : undefined;
        this.refreshSpec();
        this.registry.options.log?.('warn', '会话父身份保存失败');
        return false;
      }
    });
  }

  /** 当前回合能否插话。有暂扣消息时插话会排到它们后面，等于不能 */
  get steerable() {
    return !!this.current.turn && !!this.live?.steer && this.engine.has('steer') && !this.hasBlocked;
  }

  settleRewind() { return this.serial(() => settleRewind(this)); }
  configure(patch: ConfigureSession) { return this.serial(() => configure(this, patch)); }
  refresh() {
    void this.configure({ resources: {} }).catch(() => {
      if (this.live) this.stream.publish('notice', { level: 'warn', message: '刷新会话资源失败' });
    });
  }
  invoke = ((cap: string, op: string, payload: unknown) =>
    this.serial(() => invoke(this, cap, op, payload))) as EngineSession['invoke'];

  async stop(o?: { drain?: boolean; fastCancel?: boolean }, hostClosing = false) {
    this.retireHub();
    this.launchParent = undefined;
    this.refreshSpec();
    this.compaction.reset();
    this.compactBase = undefined;
    this.stopping = true;
    this.hostClosing = hostClosing && this.persistent;
    try {
      // 失效代只请求关闭，必须等真实 exit 或启动清理确认，不能用 close 返回合成退出。
      if (this.staleRecovery) {
        await this.live?.close(o);
        return;
      }
      if (this.failedStart && !this.live) this.saveFailedRequests();
      if (this.live) await this.live.close(o);
      else this.finishExit();
      this.checkWritable();
      if (this.live && this.persistent) this.writeBound(() => {});
      this.exit({ reason: 'closed' });
      this.checkWritable();
      this.requireExitSaved();
      this.saveUnsavedSteers();
      this.confirmFailedStart();
      this.restart = false;
    } finally { this.stopping = this.hostClosing = false; }
  }

  shutdown() { return this.serialStop(() => this.stop(undefined, true), 'shutdown'); }
  close(o?: { drain?: boolean; fastCancel?: boolean }) {
    this.registry.noteSessionClose(this);
    return this.serialStop(async () => {
      await this.stop(o, true);
      if (!this.persistent) this.registry.forget(this);
    }, 'close');
  }
  remove() {
    return this.serialStop(async () => {
      this.checkWritable();
      await this.stop();
      const { native, cwd } = this.record;
      if (native) await this.engine.adapter.nativeHistory?.remove(native, cwd);
      if (this.persistent) this.store.remove(this.sessionId);
      this.registry.forget(this);
    });
  }
}
