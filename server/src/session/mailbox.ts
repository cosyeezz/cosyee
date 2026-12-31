import { randomUUID } from 'node:crypto';
import { DamagedRecord, object, optionalText, text } from '../engine/shared/persisted.js';
import { importQueues, migrateSends, type LegacyImportOptions, type LegacyImportReport } from './legacyImport.js';
import { isMainEngineId } from '@cosyee/shared';
import type { EngineQueueItem, QueueItem, QueueMode, StopInfo } from '@cosyee/shared';
import { DeliveryLane, type EnginePort } from '../engine/runtime/deliveryLane.js';
import type { SendResult } from '@cosyee/shared';
import { fault } from '../engine/contract.js';
import type { DeliveryChoice, DeliveryClaim } from '../engine/runtime/deliveryReceipts.js';
import { userDedup, userDigest } from './userDedup.js';
import type { OpeningLookup, Store } from '../engine/runtime/store.js';
import type { Accepted, HoldReason, IncomingMessage, Mailbox, Result } from './types.js';

const HOLD_ORDER: readonly HoldReason[] = ['compact', 'handoff', 'switch', 'env', 'restart', 'imported', 'binding'];
const itemOnly = (reason: HoldReason) => reason === 'binding' || reason === 'imported';
const HOLD_SET = new Set<string>(HOLD_ORDER);
const VALID_MODES = new Set<QueueMode>(['next', 'later']);

// 消息受理和显式配置可能在同一毫秒交错。重启前的条目一定早于本进程的显式设置。
const boot = randomUUID();
let order = 0;
export const configOrder = {
  next: () => ++order,
  after(item: EngineQueueItem, setting: number) {
    return item.meta?.configBoot === boot && typeof item.meta.configOrder === 'number' && item.meta.configOrder > setting;
  },
};

export type DeliveryReservation =
  | { kind: 'prompt' }
  | { kind: 'steer'; steerOwner: string; steerTurnId: string };

export type DeferredReason = { cause?: unknown } & (
  | { error: string; holdReason?: HoldReason }
  | { error?: string; holdReason: HoldReason });

type EnginePrepared = NonNullable<Awaited<ReturnType<EnginePort['prepare']>>>;

export type DeliveryPrepared =
  | { status: 'ready'; reservation: DeliveryReservation }
  /** 会话正忙（非错误）：不记录错误、不触发 onDeliveryDeferred，等回合结束由上层调用 pump */
  | { status: 'busy' }
  /**
   * 准备失败（如启动失败、缺绑定等），必须带 error 或 holdReason 之一；消息留在队列并记录原因。
   * holdReason 为 env 时，返回那一刻 MailboxEnvPort.needsWait 必须仍为 true；否则就绪通知已经过去，不会再解除暂扣。
   */
  | ({ status: 'deferred' } & DeferredReason);

export type DeliveryOutcome =
  | { status: 'confirmed' }
  /** 驱动已接收，尚待 turn.start 事务确认，不能提前出队。 */
  | { status: 'awaiting' }
  /** 明确未投递给底层引擎（如启动失败、会话正忙），必须带 error 或 holdReason 之一；释放预留并留在队列中 */
  | ({ status: 'deferred' } & DeferredReason)
  /** 投递结果不明，保留 reserved 回执并阻塞后续自动投递，等用户 resolve */
  | { status: 'unknown'; error?: string };

export interface MailboxDeliveryPort {
  /**
   * 预留前准备会话：确保会话行、账号与工作目录已保存、引擎可用；立即发送时在此中断当前回合。
   * 不发送消息、不占用消息；启动失败或抛错均按 deferred 处理。
   */
  prepare(
    sessionId: string,
    item: EngineQueueItem,
    options?: { urgent?: boolean; bind?: (runner: object) => void },
  ): Promise<DeliveryPrepared>;
  /**
   * 将已预留回执的消息投递给会话引擎。
   * 返回 confirmed 表示引擎已受理；deferred 表示明确未投递；unknown 或抛错均按结果不明处理。
   */
  deliver(
    sessionId: string,
    item: EngineQueueItem,
    claim: DeliveryClaim,
    options?: { urgent?: boolean },
  ): Promise<DeliveryOutcome>;
}

export interface MailboxEnvPort {
  /**
   * 只读判断该会话是否需等环境（如账号在虚拟机且虚拟机未就绪）。Mailbox 自身不启动虚拟机。
   * 受理时记下的启动信息一律经 openingOf 取，目录批量判断时由信箱换成整批结果。
   */
  needsWait(sessionId: string, openingOf: OpeningLookup): boolean;
  /** 环境就绪通知；传 sessionId 表示单会话，省略表示检查所有等待环境的会话。 */
  onReady?(cb: (sessionId?: string) => void, onWaiting?: () => void): () => void;
}

export interface MailboxLogger {
  warn(message: string, ...args: unknown[]): void;
}

export type StartupRoute = 'ready' | 'staggered' | 'recovery';
export interface MailboxDeps {
  startClosed?: boolean;
  store: Store;
  delivery: MailboxDeliveryPort;
  env?: MailboxEnvPort;
  now?: () => number;
  logger?: MailboxLogger;
  /** 队列变化通知（用于推送快照） */
  onQueueChange?: (sessionId: string) => void;
  /** 撤回最后一条消息导致会话队列清空且无未决投递时触发 */
  onQueueEmpty?: (sessionId: string) => void;
  /** 准备前捕获本次失败通知的归属，不影响受理、预留、队列更新和回执结清。 */
  deliveryGuard?: (sessionId: string) => { current(): boolean; bind(runner: object): void; release(): void } | undefined;
  /** 投递明确延迟/启动失败时通知上层记录停止原因 */
  onDeliveryDeferred?: (sessionId: string, messageId: string, error?: string, cause?: unknown, current?: () => boolean) => void;
  /** 投递结果不明时通知上层展示未决确认 */
  onDeliveryUnknown?: (sessionId: string, messageId: string, error?: string, current?: () => boolean) => void;
}

export interface MailboxEntry {
  id: string;
  text: string;
  mode: QueueMode;
  at: number;
  state: 'pending' | 'held' | 'delivering' | 'unknown';
  heldReasons: HoldReason[];
  error?: string;
}

type DeliverResult =
  | 'confirmed'
  | 'confirm_persist_failed'
  | 'busy'
  | 'deferred'
  | 'unknown'
  | 'skipped'
  | 'changed'
  | 'held'
  | 'blocked'
  | 'disposed'
  | 'yield_urgent'
  | 'reservation_error';

function normalizeReasons(reasons: Iterable<HoldReason>): HoldReason[] {
  const present = new Set<HoldReason>();
  for (const r of reasons) {
    if (HOLD_SET.has(r)) present.add(r);
  }
  return HOLD_ORDER.filter((r) => present.has(r));
}

function readItemHoldReasons(item: EngineQueueItem): HoldReason[] {
  const raw = item.meta?.holdReasons;
  if (Array.isArray(raw)) {
    const valid = raw.filter((v): v is HoldReason => typeof v === 'string' && HOLD_SET.has(v));
    if (valid.length > 0) return normalizeReasons(valid);
  }
  if (item.heldReason === 'compact' || item.heldReason === 'restart') {
    return [item.heldReason];
  }
  return [];
}

/**
 * 兼容退回旧版本：旧引擎只认 compact / restart；若直接把 env / handoff / switch 写进 heldReason，
 * 旧版本既不会投递也不会在重启时释放，导致消息永久卡住。因此真实原因存 meta.holdReasons，
 * heldReason 仅在单一 compact 时写 compact，其余一律写 restart。
 */
function toLegacyHeldReason(reasons: readonly HoldReason[]): 'compact' | 'restart' {
  return reasons.length === 1 && reasons[0] === 'compact' ? 'compact' : 'restart';
}

function toProtocolHeld(reasons: readonly HoldReason[]): QueueItem['held'] {
  if (reasons.includes('binding')) return 'binding';
  if (reasons.includes('handoff')) return 'handoff';
  if (reasons.includes('compact')) return 'compact';
  if (reasons.includes('switch')) return 'switch';
  if (reasons.includes('env')) return 'env';
  return reasons.includes('restart') ? 'restart' : undefined;
}

/** 输入框只管理本机用户原件。来源在进入 QueueItem 时会丢失，不能靠正文或消息编号猜测。 */
function isUserQueueItem({ source, meta }: EngineQueueItem): boolean {
  return (source === undefined || source === 'user') && !meta?.auto && !meta?.machine && !meta?.external &&
    !meta?.origin && !meta?.compactInject && !meta?.legacyReply;
}

function extractText(item: EngineQueueItem): string {
  if (typeof item.meta?.displayText === 'string') return item.meta.displayText;
  return item.content
    .map((part) => (part.type === 'text' ? part.text : part.path ? `@"${part.path}"` : '[图片]'))
    .join('');
}

function mutableHold(item: EngineQueueItem) {
  return item.state === undefined || item.state === 'pending' || (item.state === 'held' && readItemHoldReasons(item).length > 0);
}

function withHoldReasons(item: EngineQueueItem, reasons: Iterable<HoldReason>): EngineQueueItem {
  const ordered = normalizeReasons(reasons);
  const nextMeta = item.meta ? { ...item.meta } : {};
  if (ordered.length > 0) {
    nextMeta.holdReasons = ordered;
    return {
      ...item,
      meta: nextMeta,
      state: 'held',
      heldReason: toLegacyHeldReason(ordered),
    };
  }
  delete nextMeta.holdReasons;
  const { state: _state, heldReason: _held, meta: _meta, ...rest } = item;
  return Object.keys(nextMeta).length > 0 ? { ...rest, meta: nextMeta } : rest;
}

// 只有环境扣增减时才折算旧版暂扣字段，其他变化仍按原件核对。
function samePermitItem(before: EngineQueueItem, after: EngineQueueItem) {
  const from = readItemHoldReasons(before);
  const to = readItemHoldReasons(after);
  if (from.includes('env') === to.includes('env')) return sameItem(before, after);
  return sameItem(withHoldReasons(before, to.includes('env') ? [...from, 'env'] : from.filter(r => r !== 'env')), after);
}

function sameItem(a: EngineQueueItem, b: EngineQueueItem): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function bindingOf(store: Store, sessionId: string): string | undefined {
  const record = store.get(sessionId);
  if (!record?.account || !record.cwd) return undefined;
  const { machine, type, accountId } = record.account;
  if (!machine || !type || !accountId) return undefined;
  return JSON.stringify([JSON.stringify([machine, type, accountId]), record.cwd]);
}

// 只有引擎准备完成后才能核对实际模型。换号或改配置不能改写显式首发的约束。
function checkBoundOpening(store: Store, id: string, item: EngineQueueItem) {
  const bound = item.meta?.boundOpening;
  if (bound === undefined) return;
  const row = store.get(id);
  if (!object(bound) || bound.engine !== 'pi' || !text(bound.accountId) || !text(bound.model) || !text(bound.cwd) ||
      row?.account?.machine !== 'local' || row.account.type !== 'pi' || row.account.accountId !== bound.accountId ||
      row.cwd !== bound.cwd || row.model !== bound.model) {
    throw fault('CONFLICT', '实际账号、模型或工作目录与指定的新会话绑定不符，已暂停投递');
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** 异常说明：没有内容的异常也必须给出可见文字，否则队首会无理由停住 */
function errorText(e: unknown): string {
  const text = (e instanceof Error ? e.message : String(e ?? '')).trim();
  return text || '出现未知错误，请重试';
}

/**
 * 统一会话信箱：以引擎库 `inputs` + `delivery_receipts` 为唯一持久载体，
 * 负责先落库受理、同编号去重、多种暂扣叠加与释放、准备-重查-预留-投递、撤回与投递互斥、未决处置及旧队列导入。
 */
export class SessionMailbox extends DeliveryLane implements Mailbox {
  private readonly delivery: MailboxDeliveryPort;
  private readonly env?: MailboxEnvPort;
  private readonly now: () => number;
  private readonly logger: MailboxLogger;
  private readonly onQueueChange?: (sessionId: string) => void;
  private readonly onQueueEmpty?: (sessionId: string) => void;
  private readonly onDeliveryDeferred?: MailboxDeps['onDeliveryDeferred'];
  private readonly onDeliveryUnknown?: MailboxDeps['onDeliveryUnknown'];
  private readonly deliveryGuard?: MailboxDeps['deliveryGuard'];

  /** 会话级已记录暂扣（内存态，重启后由持久化项与只读环境端口重新推导） */
  private readonly sessionHolds = new Map<string, Set<HoldReason>>();
  /** 按消息记录准备/预留/投递失败原因，只挂在出错的那条消息上 */
  private readonly itemErrors = new Map<string, Map<string, string>>();
  /** 用户又发过消息的队首：下次重投允许再次报告同一原因。原错误保留，队首仍被暂扣时照样可见。 */
  private readonly reraise = new Map<string, string>();
  /** 每会话串行泵送，防止并发投递破坏顺序 */
  private readonly pumping = new Map<string, Promise<void>>();
  private readonly pumpAgain = new Set<string>();
  private readonly unsubEnv?: () => void;
  private readonly awaitingStart = new Map<string, string>();
  private readonly generations = new Map<string, symbol>();

  private generation(id: string) {
    const token = this.generations.get(id) ?? Symbol();
    this.generations.set(id, token);
    return token;
  }

  private endGeneration(id: string) {
    if (!this.pumping.has(id) && !this.urgentCount.has(id)) this.generations.delete(id);
  }

  private closed: boolean;
  private starting = false;
  private readonly routes = new Map<string, StartupRoute>();
  private readonly credentials = new Map<string, symbol>();
  private readonly earlyUsers = new Set<string>();

  private readonly boundReceipts;
  private readonly dedup;

  merged(id: string, messageId: string) { return this.dedup.merged(id, messageId); }

  constructor(deps: MailboxDeps) {
    super(deps.store, deps.env && ((id, openingOf) => deps.env!.needsWait(id, openingOf)));
    // 确认后 inputs.item 会清空；同事务保留首发指纹，随去重键一起清理。
    this.boundReceipts = deps.store.attach(db => {
      db.exec(`CREATE TABLE IF NOT EXISTS bound_openings(id TEXT PRIMARY KEY, s TEXT NOT NULL, fingerprint TEXT NOT NULL);
        CREATE TRIGGER IF NOT EXISTS bound_openings_clear AFTER DELETE ON inputs BEGIN
          DELETE FROM bound_openings WHERE id=OLD.id AND s=OLD.s;
        END`);
      return {
        read: db.prepare('SELECT fingerprint FROM bound_openings WHERE id=?'),
        add: db.prepare('INSERT INTO bound_openings(id,s,fingerprint) VALUES(?,?,?)'),
      };
    });
    this.dedup = userDedup(deps.store);
    this.closed = !!deps.startClosed;
    this.delivery = deps.delivery;
    this.deliveryGuard = deps.deliveryGuard;
    this.env = deps.env;
    this.now = deps.now ?? (() => Date.now());
    this.logger = deps.logger ?? console;
    // 通知回调抛错只记日志：不得让已完成的投递报失败，也不得打断投递循环
    this.onQueueChange = this.guardCallback('队列变化', (id: string) => {
      this.runtime?.refresh(id);
      deps.onQueueChange?.(id);
    });
    this.onQueueEmpty = this.guardCallback('队列清空', deps.onQueueEmpty);
    this.onDeliveryDeferred = this.guardCallback('投递延后', deps.onDeliveryDeferred);
    this.onDeliveryUnknown = this.guardCallback('投递结果不明', deps.onDeliveryUnknown);

    if (this.env?.onReady) {
      this.unsubEnv = this.env.onReady((sessionId) => {
        void this.handleEnvReady(sessionId).catch((e) => {
          this.logger.warn('[mailbox] 处理环境就绪通知异常:', errorText(e));
        });
      }, () => {
        // 按需启动可能在 prepare 内发生。只标记受影响的会话，不唤醒其他队列。
        for (const id of this.collectTrackedSessions()) {
          if (this.liveEnvNeedsWait(id)) this.recordEnvHoldSync(id);
        }
      });
    }
  }

  private guardCallback<A extends unknown[]>(
    name: string,
    fn: ((...args: A) => void) | undefined,
  ): ((...args: A) => void) | undefined {
    if (!fn) return undefined;
    return (...args) => {
      try {
        fn(...args);
      } catch (e) {
        this.logger.warn(`[mailbox] ${name}通知回调异常:`, errorText(e));
      }
    };
  }

  override dispose(): void {
    if (this.disposed) return;
    super.dispose();
    this.ownerChecks.clear();
    this.credentials.clear();
    this.pumpAgain.clear();
    this.unsubEnv?.();
  }

  /** 启动或环境状态变化后，重算指定会话（或全部待投会话）的 env 暂扣状态 */
  async syncEnv(sessionId?: string): Promise<void> {
    if (!this.env || this.disposed) return;
    const targets = sessionId ? [sessionId] : this.collectTrackedSessions();
    for (const sid of targets) {
      if (this.disposed) return;
      if (this.isIsolated(sid)) continue;
      try {
        const needs = this.liveEnvNeedsWait(sid);
        const hasRecordedEnv = this.recordedHoldReasons(sid).includes('env');
        if (needs && !hasRecordedEnv) {
          this.applyHoldSync(sid, 'env');
        } else if (!needs && hasRecordedEnv) {
          this.releaseSync(sid, 'env');
        }
      } catch (e) {
        if (this.closed) throw e;
        this.logger.warn(`[mailbox] 同步环境状态失败 (${sid}):`, errorText(e));
      }
    }
  }

  private async handleEnvReady(sessionId?: string): Promise<void> {
    if (this.disposed) return;
    const targets = sessionId ? [sessionId] : this.collectTrackedSessions();
    for (const sid of targets) {
      if (this.disposed) return;
      if (this.isIsolated(sid)) continue;
      try {
        if (this.liveEnvNeedsWait(sid)) continue;
      } catch (e) {
        // 通知本身已说明环境就绪，读不出就按就绪处理，由投递循环重新判断。
        this.logger.warn(`[mailbox] 环境就绪时读取状态失败，改由投递循环重新判断 (${sid}):`, errorText(e));
      }
      try {
        if (this.recordedHoldReasons(sid).includes('env')) {
          this.releaseSync(sid, 'env');
        } else {
          // 按当前状态判断：即使之前未记过 env 暂扣（如 sendNow 结束瞬间环境未就绪）也唤醒一次
          this.wakeHead(sid);
        }
      } catch (e) {
        this.logger.warn(`[mailbox] 环境就绪释放失败 (${sid}):`, errorText(e));
        this.wakeHead(sid);
      }
    }
  }

  get gateClosed() { return this.closed; }
  protected override canStartSystem(id: string) { return !this.closed && !this.blocksOrdinary(id); }
  protected override canPump(id: string) { return !this.routes.has(id) && this.canStartSystem(id); }

  // 数据隔离、持久归属和本次启动是否已接管是三件不同的事。
  private readonly isolated = new Set<string>();
  private readonly ownerChecks = new Map<string, (message: string, text: string) => boolean>();
  isIsolated(id: string) { return this.isolated.has(id); }
  blocksOrdinary(id: string) { return this.isIsolated(id) || this.store.hasManagedSession(id); }
  ownerHeld(id: string) {
    return !this.disposed && !this.isIsolated(id) && !this.ownerChecks.has(id) && this.store.hasManagedSession(id);
  }

  // 只开放原信通道。接管不清持久标记；准备、预留时仍须复核当前授权和原文。
  takeOwner(id: string, check: (message: string, text: string) => boolean) {
    if (this.closed || this.disposed || this.isIsolated(id) || !this.store.hasManagedSession(id) || this.hasBlockedDelivery(id)) return false;
    const head = this.store.pending(id, true, 1)[0];
    if (head && !this.matchesLetter(head, check)) return false;
    this.ownerChecks.set(id, check);
    this.routes.delete(id);
    if (head) this.wakeHead(id);
    return true;
  }
  private matchesLetter(item: EngineQueueItem, check?: (message: string, text: string) => boolean) {
    const [part] = item.content;
    if (item.source !== 'system' || item.content.length !== 1 || part?.type !== 'text') return false;
    try { return check?.(item.messageId, part.text) === true; }
    catch { return false; }
  }
  private authorizedItem(id: string, item: EngineQueueItem) {
    return !this.isIsolated(id) && (!this.store.hasManagedSession(id) || this.matchesLetter(item, this.ownerChecks.get(id)));
  }
  private pumpReady(id: string) {
    // 归属复核也会读库，显式 pump 和后台唤醒都可能晚于关库。
    try {
      if (this.canPump(id)) return true;
      if (this.closed || this.disposed || !this.ownerChecks.has(id) || this.hasBlockedDelivery(id)) return false;
      const head = this.store.pending(id, true, 1)[0];
      return !!head && this.authorizedItem(id, head);
    } catch (e) {
      this.logger.warn(`[mailbox] 投递资格读取失败 (${id}):`, errorText(e));
      return false;
    }
  }
  isolate(id: string) {
    if (this.isolated.has(id)) return;
    this.ownerChecks.delete(id);
    this.isolated.add(id);
    this.invalidateRecovery(id);
    this.logger.warn(`[mailbox] ${this.sessionError(id)} (${id})`);
  }

  async startup(queuesDir: string, plan: () => ReadonlyMap<string, StartupRoute> | Promise<ReadonlyMap<string, StartupRoute>>,
    isolate?: (id: string, error: unknown) => void, allowed?: (id: string) => boolean) {
    if (!this.closed || this.starting || this.disposed) throw new Error('信箱已启动、正在启动或已关闭');
    this.starting = true;
    try {
      const files = this.importLegacyQueues(queuesDir, { allowed });
      const sends = this.migrateLegacySends(isolate, allowed);
      const routes = new Map(await plan());
      await this.syncEnv();
      if (this.disposed) throw new Error('信箱已关闭');
      const pending = this.store.pendingSessions();
      for (const id of pending) {
        if (allowed && !allowed(id)) routes.set(id, 'recovery');
        if (routes.has(id)) continue;
        routes.set(id, 'recovery');
        this.logger.warn(`[mailbox] 待投会话未指定恢复去向，等待恢复放行 (${id})`);
      }
      for (const [id, route] of routes) {
        if (route !== 'ready' && !(route === 'staggered' && this.earlyUsers.has(id))) this.routes.set(id, route);
      }
      this.earlyUsers.clear();
      this.closed = false;
      for (const id of pending) this.wakeHead(id);
      return { files, sends };
    } finally { this.starting = false; }
  }

  /** 在线系统头失联后与断电恢复走同一放行点：先结清，再由主宿主按原绑定准备。 */
  awaitSettlement(id: string) {
    if (!this.disposed && !this.closed && !this.routes.has(id) && this.hasBlockedDelivery(id)) this.routes.set(id, 'recovery');
  }

  allowSession(id: string, route: 'staggered' | 'recovery', permit?: () => boolean): boolean {
    if (this.closed || this.disposed || this.routes.get(id) !== route) return false;
    if (permit && !permit()) return false;
    this.routes.delete(id);
    this.wakeHead(id);
    return true;
  }

  private userReady(id: string) {
    if (this.closed) this.earlyUsers.add(id);
    else if (this.routes.get(id) === 'staggered') this.routes.delete(id);
  }

  private readonly engines = new Map<string, EnginePort>();
  private readonly localAttempts = new Set<string>();
  private readonly frozenAttempts = new Set<string>();

  override beginAttempt(attempt: string) {
    super.beginAttempt(attempt);
    this.localAttempts.add(attempt);
  }
  private readonly scheduled = new Map<string, symbol>();

  detach(id: string) {
    this.engines.delete(id);
    this.systemHeads.delete(id);
    this.afterSystem.delete(id);
    this.preparing.delete(id);
    this.generations.delete(id);
    this.pumping.delete(id);
    this.pumpAgain.delete(id);
    this.urgentCount.delete(id);
    this.invalidateRecovery(id);
    this.scheduled.delete(id);
  }

  invalidateRecovery(id: string) {
    this.credentials.delete(id);
  }

  /** 只在持有句柄串行权的引擎命令中调用。主会话 accept 不等待首投，也不撤销受理。 */
  async submit(id: string, item: EngineQueueItem, port: EnginePort, onlyTurn: boolean | 'compact', retry?: string): Promise<SendResult> {
    if (this.blocksOrdinary(id)) throw fault('CONFLICT', '会话不能普通投递');
    const key = item.messageId;
    let duplicate = false;
    let behind = false;
    let held = false;
    port.write(() => {
      if (this.store.seen(id, key) || this.store.receipts.stateOf(id, key)) { duplicate = true; return; }
      if (!onlyTurn && (!item.source || item.source === 'user') && !item.meta?.auto && !item.meta?.machine) this.releaseLegacy(id);
      behind = this.store.deliveryPrefix(id, 1).length > 0;
      const reasons = [...(this.sessionHolds.get(id) ?? [])].filter(r => !itemOnly(r));
      held = reasons.length > 0 || this.store.hasHeldThrough(id);
      // 仅本轮有效的本机整理插话可以越过自己的压缩暂停，不能越过其他原因。
      if (onlyTurn === 'compact' && item.source === 'system' && held && this.holdReasons(id).every(r => r === 'compact')) held = false;
      if (onlyTurn && held) throw fault('CONFLICT', '消息暂扣中');
      // 限本轮的插话只能和预留一起提交，不能留下可供下一轮拾取的普通输入。
      if (!onlyTurn) this.store.enqueue(id, reasons.length ? withHoldReasons(item, reasons) : item);
    });
    if (duplicate) return { state: 'duplicate' };
    this.engines.set(id, port);
    if (!onlyTurn) this.onQueueChange?.(id);
    if (!held && (!behind || item.mode !== 'queue')) {
      const result = await this.attemptEngine(id, item, port, { first: true, onlyTurn, retry, urgent: item.mode === 'now' });
      if (result) return result;
    }
    if (onlyTurn) throw fault('CONFLICT', '回合已结束');
    if (behind && !held && port.valid()) this.wakeHead(id);
    return { state: 'queued' };
  }

  private rejectFirst(id: string, item: EngineQueueItem) {
    this.store.transaction(() => {
      const current = this.store.inputState(id, item.messageId).item;
      if (current && sameItem(current, item) && !this.store.receipts.protectedId(id, item.messageId)) {
        this.store.reject(id, item.messageId);
      }
    });
    this.onQueueChange?.(id);
  }

  async sendQueued(id: string, messageId: string, port: EnginePort) {
    const { item, state } = this.store.inputState(id, messageId);
    if (!item || state === 'confirmed') throw fault('INVALID_ARGUMENT', '消息不在队列中');
    if (this.store.hasHeldThrough(id, messageId) || this.store.receipts.hasPending(id)) {
      throw fault('CONFLICT', '消息暂扣中');
    }
    this.engines.set(id, port);
    const result = await this.attemptEngine(id, item, port, { urgent: true });
    if (!result) throw fault('CONFLICT', '消息暂扣中或队列已变更');
    return result;
  }

  async resumeQueue(id: string, port: EnginePort) {
    if (!port.valid() || this.store.receipts.hasPending(id)) return;
    const head = this.store.deliveryPrefix(id, 1)[0];
    if (!head || readItemHoldReasons(head).length) return;
    this.engines.set(id, port);
    await this.attemptEngine(id, head, port, {});
  }

  // 两种预留完成后，只有这里允许交给引擎。以后在调用 deliver 前同步检查会话删除状态。
  private dispatch(sessionId: string, claim: DeliveryClaim, target: { prepared: EnginePrepared; direct: boolean }): Promise<SendResult>;
  private dispatch(sessionId: string, claim: DeliveryClaim, target: { item: EngineQueueItem; urgent?: boolean }): Promise<DeliveryOutcome>;
  private dispatch(sessionId: string, claim: DeliveryClaim, target: { prepared: EnginePrepared; direct: boolean } | { item: EngineQueueItem; urgent?: boolean }) {
    return 'prepared' in target
      ? target.prepared.deliver(claim, target.direct)
      : this.delivery.deliver(sessionId, target.item, claim, target.urgent ? { urgent: true } : undefined);
  }

  private async attemptEngine(id: string, item: EngineQueueItem, port: EnginePort, options: {
    first?: boolean; onlyTurn?: boolean | 'compact'; retry?: string; urgent?: boolean;
  }): Promise<SendResult | undefined> {
    const { first, onlyTurn, retry, urgent } = options;
    const available = () => this.engines.get(id) === port && !this.disposed && !this.systemHeads.has(id) && !this.urgentCount.has(id)
      && (this.canPump(id) || (!urgent && !first && !onlyTurn && !retry && this.pumpReady(id) && this.authorizedItem(id, item)))
      && !this.liveEnvNeedsWait(id) && (!this.sessionHolds.get(id)?.size
        || (onlyTurn === 'compact' && item.source === 'system' && this.sessionHolds.get(id)?.size === 1 && this.sessionHolds.get(id)?.has('compact')));
    if (this.preparing.has(id) || !available()) return;
    const token = Symbol();
    this.preparing.set(id, token);
    let reserving = false;
    try {
      const prepared = await port.prepare(item, !!urgent);
      if (!prepared || this.preparing.get(id) !== token || !available() || !prepared.ready() || !available()) return;
      checkBoundOpening(this.store, id, item);
      const steer = prepared.steer;
      if (onlyTurn && !steer) return;
      if (!steer && this.store.receipts.hasPending(id)) return;
      let changed = false;
      const recheck = () => {
        if (onlyTurn) {
          if (this.store.seen(id, item.messageId) || this.store.receipts.stateOf(id, item.messageId)
              || (this.store.hasHeldThrough(id) && (onlyTurn !== 'compact' || item.source !== 'system' || this.holdReasons(id).some(r => r !== 'compact')))) return false;
          this.store.enqueue(id, item);
          return true;
        }
        const current = urgent || steer ? this.store.inputState(id, item.messageId).item : this.store.deliveryPrefix(id, 1)[0];
        return !!current && sameItem(current, item) && !readItemHoldReasons(current).length
          && (!(urgent || steer) || !this.store.hasHeldThrough(id, item.messageId));
      };
      let claim: DeliveryClaim | false;
      try {
        reserving = true;
        claim = this.store.receipts.reserve(id, randomUUID(), [item], steer ? 'steer' : 'prompt', {
          binding: port.binding, ...steer,
          checkQueue: () => {
            changed = !this.authorizedItem(id, item) || !recheck();
            return !changed;
          },
          origin: retry === undefined ? undefined : { kind: 'retry', token: retry },
        });
      } catch (cause) {
        throw fault('INTERNAL', '消息投递预留失败，本次未发送，请从队列重试。', {
          cause, retryable: true, detail: { phase: 'delivery-reservation', sent: false, messageId: item.messageId },
        });
      }
      if (changed) return;
      if (!claim) throw fault('CONFLICT', '消息已变更或正在投递');
      reserving = false;
      this.preparing.delete(id);
      return await this.dispatch(id, claim, { prepared, direct: !!first && !urgent });
    } catch (error) {
      if (this.engines.get(id) !== port) throw error;
      if (first && !onlyTurn && !reserving && !this.store.receipts.stateOf(id, item.messageId)) this.rejectFirst(id, item);
      throw error;
    } finally {
      if (this.preparing.get(id) === token) this.preparing.delete(id);
    }
  }

  // 只在冷恢复签出与兑现时读。会话版本不随模型、待答或同值重写停止记录而变化。
  private recoveryKey(id: string) {
    const row = this.store.get(id);
    // 已有行损坏时不能退回 opening。
    const first = row === undefined ? this.opening(id) : undefined;
    const version = row ? this.store.usageVersion(id) : undefined;
    if (row) {
      if (row.kind !== 'chat' || row.ephemeral || row.requests?.length || !row.cwd?.trim()
          || !row.account?.machine || !row.account.type || !row.account.accountId || !version
          || typeof row.model !== 'string' || (row.model !== '' && !row.model.trim())) return;
    } else if (!first || first.machine !== 'local' || !isMainEngineId(first.engine) || !first.cwd.trim() || !first.accountId.trim()) return;
    const saved = this.store.readStopRow(id);
    const stop = saved?.data as StopInfo | undefined;
    if (saved && (!object(stop) || !text(stop.state) || !optionalText(stop.account) || !optionalText(stop.cwd))) {
      throw new DamagedRecord('停止记录损坏');
    }
    if (stop?.error || stop?.quotaCompact || stop?.state === 'compacting' || stop?.state === 'retrying'
        || (stop?.account && stop.account !== (row?.account.accountId ?? first?.accountId))
        || (stop?.cwd && stop.cwd !== (row?.cwd ?? first?.cwd))) return;
    return row ? JSON.stringify([row.account.machine, row.account.type, row.account.accountId, row.cwd, row.model, saved?.identity, version, this.store.bindingEpoch(id)])
      : JSON.stringify(['opening', first, saved?.identity]);
  }

  recoveryPermit(id: string, instance: () => unknown) {
    this.invalidateRecovery(id);
    const binding = this.recoveryKey(id);
    const owner = instance();
    const items = this.store.pending(id, true);
    const flowHolds = () => this.recordedHoldReasons(id).filter(r => r !== 'env');
    const active = () => [...(this.sessionHolds.get(id) ?? [])].some(r => r !== 'env');
    const holds = flowHolds();
    if (this.disposed || !binding || owner == null || !items.length || this.store.receipts.hasPending(id)
        || this.store.hasAnyInflight(id)
        || active() || holds.some(r => r !== 'restart')
        || items.some(q => (q.state !== undefined && q.state !== 'pending' && q.state !== 'held')
          || (q.state === 'held' && !q.heldReason) || (q.heldReason !== undefined && q.heldReason !== 'restart'))) return;
    const key = Symbol();
    this.credentials.set(id, key);
    return () => {
      if (this.credentials.get(id) !== key) return false;
      this.invalidateRecovery(id);
      if (this.closed || this.disposed || instance() !== owner || this.routes.get(id) === 'staggered') return false;
      const valid = this.store.transaction(() => {
        if (this.recoveryKey(id) !== binding || this.store.hasAnyInflight(id)
            || this.store.receipts.hasPending(id) || active()
            || JSON.stringify(flowHolds()) !== JSON.stringify(holds)) return false;
        const current = this.store.pending(id, true, items.length);
        if (current.length < items.length || items.some((item, i) => !samePermitItem(item, current[i]!))) return false;
        this.releaseLegacy(id, 'restart', items.length);
        return true;
      });
      if (!valid) return false;
      this.routes.delete(id);
      try { if (holds.length) this.onQueueChange?.(id); }
      catch (error) { console.warn('[mailbox] 重启放行后通知失败', error); }
      try { this.wakeHead(id); }
      catch (error) { console.warn('[mailbox] 重启放行后唤醒失败', error); }
      return true;
    };
  }

  boundFingerprint(messageId: string) {
    return this.boundReceipts.read.get(messageId)?.fingerprint;
  }

  messageState(id: string, messageId: string): MailboxEntry['state'] | 'absent' | 'confirmed' | 'withdrawn' | 'discarded' | 'resent' {
    const { state, attempt, item } = this.store.inputState(id, messageId);
    if (state === 'reserved') return this.isDelivering(String(attempt)) ? 'delivering' : 'unknown';
    if (state === 'confirmed' || state === 'withdrawn' || state === 'discarded' || state === 'resent') return state;
    if (item) return readItemHoldReasons(item).length || this.sessionHolds.get(id)?.size || this.liveEnvNeedsWait(id) ? 'held' : 'pending';
    return this.store.seen(id, messageId) ? 'confirmed' : 'absent';
  }

  pendingSessions(): readonly string[] {
    const ids = new Set(this.store.pendingSessions());
    for (const r of this.store.receipts.pendingSessions()) ids.add(r.sessionId);
    for (const r of this.store.inflight()) ids.add(r.sessionId);
    return [...ids];
  }

  hasOutstanding(id: string): boolean {
    return this.hasPending(id) || this.store.hasAnyInflight(id) || !!this.opening(id);
  }

  /** 同一数据库快照内合并普通输入和未决系统头，保留原位置。 */
  projection(id: string, options: { confirmed?: DeliveryClaim; frozen?: string; consumed?: ReadonlySet<string> } = {}) {
    const { store } = this;
    if (options.frozen && this.localAttempts.has(options.frozen)) this.frozenAttempts.add(options.frozen);
    if (options.confirmed) {
      const next = store.confirmedQueue(id);
      if (next) return { ...next, unknown: new Map<string, { attempt: string; item: EngineQueueItem }>() };
    }
    return store.transaction(() => {
      const queue = store.pending(id, true);
      const unsent = queue.length ? store.receipts.unsentBindings(id) : undefined;
      const unknown = new Map<string, { attempt: string; item: EngineQueueItem }>();
      const blocked = store.receipts.blocked(id);
      if (!blocked.length) return { queue, unknown, unsent };
      const positions = new Map(queue.map((item, i) => [item.messageId, i] as const));
      const heads: EngineQueueItem[] = [];
      for (const { attempt, item } of blocked) {
        const index = positions.get(item.messageId);
        if (options.consumed?.has(item.messageId)) continue;
        if (index !== undefined && !this.frozenAttempts.has(attempt) && options.frozen !== attempt
            && (this.localAttempts.has(attempt) || this.activeDeliveries.has(attempt) || this.awaitingStart.has(attempt))) continue;
        const projected: EngineQueueItem = { ...item, state: 'started' };
        unknown.set(item.messageId, { attempt, item: projected });
        if (index !== undefined) queue[index] = projected;
        else if (store.receipts.systemHead(id, attempt) === item.messageId) heads.push(projected);
        else throw new Error('未决投递缺少原输入');
      }
      const items = heads.concat(queue);
      return { queue: options.consumed?.size ? items.filter(q => !options.consumed!.has(q.messageId)) : items, unknown, unsent };
    });
  }

  discardInputs(id: string, discard: readonly string[]) {
    const { store } = this;
    const old = new Set(discard);
    // 同一预留须整体结清，混有新原件时不能按旧回合一起丢弃。
    const blocked = store.receipts.blocked(id);
    const attempts = new Set(blocked.filter(row => old.has(row.item.messageId)).map(row => row.attempt));
    if (blocked.some(row => attempts.has(row.attempt) && !old.has(row.item.messageId))) throw new Error('回退期间投递组已变更');
    for (const attempt of attempts) {
      if (!store.receipts.resolve(id, attempt, 'discard')) throw new Error('投递状态已变更');
    }
    const unsent = store.receipts.unsentBindings(id);
    const kept = new Set<string>();
    for (const item of store.pending(id, true)) {
      const key = item.messageId;
      if (!old.has(key)) kept.add(key);
      else if (unsent.has(key)) store.acknowledge(id, key);
      else if (!store.receipts.withdraw(id, key)) throw new Error('队列已变更');
    }
    store.clearEmptyOpening(id);
    return () => {
      this.invalidateRecovery(id);
      for (const attempt of attempts) this.awaitingStart.delete(attempt);
      for (const key of this.itemErrors.get(id)?.keys() ?? []) if (!kept.has(key)) this.clearItemError(id, key);
      if (!kept.size) {
        this.removeSessionHold(id, 'env');
        this.onQueueEmpty?.(id);
      }
      this.onQueueChange?.(id);
    };
  }

  forget(id: string) {
    this.detach(id);
    this.store.remove(id);
    this.generations.delete(id);
    this.pumping.delete(id);
    this.pumpAgain.delete(id);
    this.urgentCount.delete(id);
    this.preparing.delete(id);
    this.systemHeads.delete(id);
    this.afterSystem.delete(id);
    this.routes.delete(id);
    this.ownerChecks.delete(id);
    this.isolated.delete(id);
    this.earlyUsers.delete(id);
    this.invalidateRecovery(id);
    this.sessionHolds.delete(id);
    this.flowHolds.delete(id);
    this.itemErrors.delete(id);
    this.reraise.delete(id);
    for (const [attempt, session] of this.awaitingStart) if (session === id) this.awaitingStart.delete(attempt);
  }

  private collectTrackedSessions(): string[] {
    const ids = new Set<string>(this.sessionHolds.keys());
    for (const sid of this.store.pendingSessions()) ids.add(sid);
    return [...ids];
  }

  /** 读取会话当前的全部有效暂扣原因（已记录原因 + 实时环境） */
  holdReasons(sessionId: string): HoldReason[] {
    return this.effectiveHoldReasons(sessionId);
  }

  /** 仅读取已记录的暂扣原因（内存态 + 持久项上保存的原因），不含实时环境判断 */
  private recordedHoldReasons(sessionId: string, items = this.store.heldItems(sessionId)): HoldReason[] {
    const reasons = new Set<HoldReason>(this.sessionHolds.get(sessionId) ?? []);
    for (const item of items) {
      for (const r of readItemHoldReasons(item)) reasons.add(r);
    }
    return normalizeReasons(reasons);
  }

  /**
   * 除环境外真正拦住投递的暂扣。env 记录只用于展示和唤醒，是否拦住一律看实时环境：
   * 通知那一刻没清成功的过期记录，由投递循环补清，不会一直挡着。
   */
  private hasBlockingHold(sessionId: string, throughMessageId?: string): boolean {
    for (const reason of this.sessionHolds.get(sessionId) ?? []) {
      if (reason !== 'env') return true;
    }
    // 立即发送只看目标和它前面的条目。准备可能中断当前回合，前后两次检查范围必须一致。
    const candidates = throughMessageId ? this.store.heldItems(sessionId, throughMessageId)
      : this.store.pending(sessionId, true, 1);
    for (const item of candidates) {
      if (readItemHoldReasons(item).some(r => r !== 'env' && !(r === 'binding' && throughMessageId === item.messageId))) return true;
    }
    return false;
  }

  private effectiveHoldReasons(sessionId: string, items?: EngineQueueItem[], openingOf?: OpeningLookup): HoldReason[] {
    const reasons = new Set<HoldReason>(this.recordedHoldReasons(sessionId, items));
    if (this.liveEnvNeedsWait(sessionId, openingOf)) reasons.add('env');
    return normalizeReasons(reasons);
  }

  hasBlockedDelivery(sessionId: string): boolean {
    return this.store.receipts.hasPending(sessionId);
  }

  private pendingFrom(id: string, batch?: { pending: ReadonlySet<string>; receipts: ReadonlySet<string> }) {
    return this.isIsolated(id) || (batch ? batch.pending.has(id) : this.store.pending(id, true, 1).length > 0)
      || (batch ? batch.receipts.has(id) : this.store.receipts.hasPending(id));
  }

  hasPending(sessionId: string): boolean {
    return this.pendingFrom(sessionId);
  }

  /** undefined 表示无待投递，空数组表示有待投递但未扣。逐会话解析，损坏不波及同批其他会话。 */
  directoryPending() {
    const { pending, held, corrupt } = this.store.directoryInputs();
    const batch = { pending, receipts: new Set(this.store.receipts.pendingSessions().map(row => row.sessionId)) };
    // 只有判断环境等待时才用得到，用到才读，整批只读一次；读失败也记住，不逐会话重试。
    let openings: { rows: ReturnType<Store['openings']> } | { error: unknown } | undefined;
    const openingOf: OpeningLookup = id => {
      if (!openings) {
        try { openings = { rows: this.store.openings() }; }
        catch (error) { openings = { error }; }
      }
      if ('error' in openings) throw openings.error;
      return openings.rows.get(id);
    };
    return (id: string) => {
      if (corrupt.has(id)) throw new SyntaxError(`会话 ${id} 的待投递消息损坏`);
      if (!this.pendingFrom(id, batch)) return undefined;
      return this.effectiveHoldReasons(id, held.get(id)?.map(item => JSON.parse(item)) ?? [], openingOf);
    };
  }

  /** 返回该会话当前第一条记录的错误原因（兼容上层汇总查询） */
  sessionError(sessionId: string): string | undefined {
    if (this.ownerHeld(sessionId)) return '负责人会话等待管家核验接管';
    if (this.isIsolated(sessionId)) return '会话数据损坏，已暂停投递，请修复后重启';
    const map = this.itemErrors.get(sessionId);
    if (!map || map.size === 0) return undefined;
    for (const err of map.values()) return err;
    return undefined;
  }

  /** 先落库再返回，按 (sessionId, messageId) 幂等去重（重启后仍有效）。 */
  acceptOwner(m: IncomingMessage) { return this.enqueueMessage(m, 'message', true); }
  accept(m: IncomingMessage, purpose: 'message' | 'resume' = 'message', localReplies?: Parameters<typeof userDigest>[2]) {
    return this.enqueueMessage(m, purpose, false, localReplies);
  }
  private async enqueueMessage(m: IncomingMessage, purpose: 'message' | 'resume', owner: boolean,
    localReplies?: Parameters<typeof userDigest>[2]): Promise<Accepted> {
    const resume = purpose === 'resume';
    if (resume && m.source !== 'system') throw new Error('续接说明必须是系统消息');
    if (!isNonEmptyString(m.sessionId)) throw new Error('sessionId 不能为空');
    if (!isNonEmptyString(m.messageId)) throw new Error('messageId 不能为空');
    if (typeof m.text !== 'string') throw new Error('消息正文必须是字符串');
    if (owner ? this.disposed || this.closed || this.isIsolated(m.sessionId) || this.hasBlockedDelivery(m.sessionId) || m.source !== 'system' ||
        !this.ownerChecks.get(m.sessionId)?.(m.messageId, m.text) : this.blocksOrdinary(m.sessionId)) throw new Error(this.sessionError(m.sessionId) ?? '负责人会话只接受管家原信');
    const envWait = this.liveEnvNeedsWait(m.sessionId);
    const user = !m.source && !m.auto && !m.machine;
    let holds: HoldReason[] = [];
    const baseItem = this.inputItem(m);
    const digest = localReplies && user && !m.external && !m.bound && !m.origin && !resume
      ? userDigest(m.text, baseItem.mode === 'steer' ? 'next' : 'later', localReplies) : undefined;
    const inserted = this.store.transaction(() => {
      if (this.store.seen(m.sessionId, m.messageId) || this.store.receipts.stateOf(m.sessionId, m.messageId) !== undefined) {
        if (this.boundFingerprint(m.messageId) !== m.bound?.fingerprint) throw fault('CONFLICT', '同号消息与显式首发不符');
        return false;
      }
      if (digest && this.dedup.check(m.sessionId, m.messageId, digest, this.now())) return false;
      if (m.bound) this.boundReceipts.add.run(m.messageId, m.sessionId, m.bound.fingerprint);
      this.ensureOpening(m, baseItem.at);
      if (resume && (this.store.receipts.hasPending(m.sessionId) || this.holdReasons(m.sessionId).includes('binding'))) {
        throw new Error('有投递或绑定尚未确认');
      }
      if (user || resume) this.releaseLegacy(m.sessionId, resume ? 'resume' : 'user');
      const inherited = this.recordedHoldReasons(m.sessionId).filter(r => !itemOnly(r));
      holds = envWait ? normalizeReasons([...inherited, 'env']) : inherited;
      this.store.enqueue(m.sessionId, holds.length ? withHoldReasons(baseItem, holds) : baseItem, resume ? 'head' : 'tail');
      return true;
    });
    if (!inserted) return { messageId: m.messageId, duplicate: true };
    if (user) {
      this.userReady(m.sessionId);
      // 上层受理后会清掉旧停止提示；自动唤醒仍按原因去重。
      const head = this.store.pending(m.sessionId, true, 1)[0];
      if (head && this.getItemError(m.sessionId, head.messageId)) this.reraise.set(m.sessionId, head.messageId);
    }
    if (envWait && !this.disposed) this.addSessionHold(m.sessionId, 'env');
    this.onQueueChange?.(m.sessionId);
    if (!this.disposed && holds.length === 0 && !this.store.receipts.hasPending(m.sessionId)) {
      this.wakeHead(m.sessionId);
    }
    return { messageId: m.messageId, duplicate: false, ...(holds.length && { held: holds }) };
  }

  private inputItem(m: IncomingMessage): EngineQueueItem {
    const mode: QueueMode = VALID_MODES.has(m.mode) ? m.mode : 'later';

    const meta: Record<string, unknown> = {};
    if (m.config !== undefined) {
      meta.config = m.config;
      meta.configBoot = boot;
      meta.configOrder = configOrder.next();
    }
    if (m.bound) meta.boundOpening = { engine: m.bound.engine, accountId: m.bound.accountId, model: m.bound.model, cwd: m.opening?.cwd };
    if (m.origin !== undefined) meta.origin = m.origin;
    if (m.auto === true) meta.auto = true;
    if (m.external === true) meta.external = true;
    if (m.machine !== undefined) meta.machine = m.machine;

    const baseItem: EngineQueueItem = {
      messageId: m.messageId,
      content: [{ type: 'text', text: m.text }],
      mode: mode === 'next' ? 'steer' : 'queue',
      at: this.now(),
      ...(m.source !== undefined ? { source: m.source } : {}),
      ...(Object.keys(meta).length > 0 ? { meta } : {}),
    };

    return baseItem;
  }

  opening(id: string) { return this.store.opening(id); }

  private ensureOpening({ sessionId, opening }: IncomingMessage, at: number) {
    const saved = this.opening(sessionId);
    if (saved) {
      if (opening && (['cwd', 'engine', 'machine', 'accountId', 'isNew'] as const).some(k => opening[k] !== saved[k])) {
        throw new Error('首条消息的会话启动信息已变更');
      }
      return;
    }
    if (bindingOf(this.store, sessionId)) return;
    if (!opening || !isMainEngineId(opening.engine) || typeof opening.isNew !== 'boolean'
        || ![opening.cwd, opening.machine, opening.accountId].every(v => isNonEmptyString(v) && v.trim())) {
      throw new Error('缺少完整的会话启动信息，无法受理消息');
    }
    this.store.insertOpening(sessionId, { ...opening, at });
  }

  /** 在中断头预留事务内调用；若仍有活跃流程或绑定冲突，连同旧扣变更一起回滚。 */
  protected override releaseResumeTail(id: string) {
    this.releaseLegacy(id, 'resume');
    // 仅属于旧消息的导入扣不拦单独续接头，也不能随头一起解除。
    return this.holdReasons(id).every(reason => reason === 'imported');
  }

  private releaseLegacy(id: string, purpose: 'user' | 'resume' | 'restart' = 'user', limit = Infinity): boolean {
    let changed = false;
    const live = this.sessionHolds.get(id);
    const candidates = Number.isFinite(limit) ? this.store.pending(id, true, limit) : this.store.heldItems(id);
    for (const item of candidates) {
      const reasons = readItemHoldReasons(item);
      const keep = reasons.filter(r => live?.has(r) || !(r === 'restart' || (r === 'imported' && purpose === 'user') ||
        (r === 'compact' && purpose === 'resume')));
      if (keep.length === reasons.length || !mutableHold(item) || this.store.receipts.protectedId(id, item.messageId)) continue;
      if (!this.store.updatePending(id, item, withHoldReasons(item, keep))) throw new Error('队列已变更');
      changed = true;
    }
    return changed;
  }

  continueSession(id: string): void {
    if (this.disposed) return;
    const changed = this.store.transaction(() => this.releaseLegacy(id));
    this.userReady(id);
    if (changed) this.onQueueChange?.(id);
    this.wakeHead(id);
  }

  /** 交接和排空需查看完整队列；发给输入框的快照只取用户原件。两者均排除投递中的项。 */
  queue(sessionId: string, view: 'all' | 'user' = 'all'): QueueItem[] {
    return this.entries(sessionId, view)
      .filter((e) => e.state !== 'delivering')
      .map((e) => {
        const held = toProtocolHeld(e.heldReasons);
        return {
          id: e.id,
          text: e.text,
          mode: e.mode,
          at: e.at,
          ...(held ? { held } : {}),
        };
      });
  }

  /** 返回包含完整暂扣原因、投递中/未决状态和逐条错误信息的队列明细。 */
  entries(sessionId: string, view: 'all' | 'user' = 'all'): MailboxEntry[] {
    const isolated = this.isIsolated(sessionId);
    const blockedIds = new Set<string>();
    const out: MailboxEntry[] = [];
    let blocked: Array<{ attempt: string; item: EngineQueueItem }>;
    try { blocked = this.store.receipts.blocked(sessionId); }
    catch (error) {
      if (!isolated || !(error instanceof SyntaxError || error instanceof DamagedRecord)) throw error;
      // 未决组本身损坏时，不把组内其余原件误报为普通待投。
      blocked = [];
    }

    for (const { attempt, item } of blocked) {
      blockedIds.add(item.messageId);
      if (view === 'user' && !isUserQueueItem(item)) continue;
      const delivering = this.isDelivering(attempt);
      out.push({
        id: item.messageId,
        text: extractText(item),
        mode: item.mode === 'steer' ? 'next' : 'later',
        at: item.at,
        state: delivering ? 'delivering' : 'unknown',
        heldReasons: [],
      });
    }

    const liveEnvWait = !isolated && this.liveEnvNeedsWait(sessionId);
    const memHolds = this.sessionHolds.get(sessionId);

    const inputs = isolated ? this.store.readableInputs(sessionId) : this.store.pending(sessionId, true);
    for (const item of inputs) {
      if (blockedIds.has(item.messageId) || (view === 'user' && !isUserQueueItem(item))) continue;
      const reasons = new Set<HoldReason>(readItemHoldReasons(item));
      if (memHolds) {
        for (const r of memHolds) reasons.add(r);
      }
      if (liveEnvWait) reasons.add('env');
      const ordered = normalizeReasons(reasons);
      const itemErr = this.getItemError(sessionId, item.messageId);
      out.push({
        id: item.messageId,
        text: extractText(item),
        mode: item.mode === 'steer' ? 'next' : 'later',
        at: item.at,
        state: ordered.length > 0 ? 'held' : 'pending',
        heldReasons: ordered,
        ...(itemErr ? { error: itemErr } : {}),
      });
    }

    return out;
  }

  /** 撤回编辑只允许用户原件；内部按编号停止还须能撤销定时任务或跨机消息。 */
  async cancel(sessionId: string, messageId: string, purpose: 'edit' | 'stop' = 'edit'): Promise<Result<{ text: string }>> {
    if (isNonEmptyString(sessionId) && this.store.hasManagedSession(sessionId)) return { ok: false, code: 409, error: '负责人原信不可撤回' };
    if (!isNonEmptyString(sessionId) || !isNonEmptyString(messageId)) {
      return { ok: false, code: 400, error: '会话或消息编号无效' };
    }
    if (this.disposed) {
      return { ok: false, code: 409, error: '正在关闭' };
    }

    const item = this.store.pending(sessionId, true).find((entry) => entry.messageId === messageId);
    if (!item) {
      const receipt = this.store.receipts.stateOf(sessionId, messageId);
      if (receipt?.state === 'reserved') {
        return { ok: false, code: 409, error: '消息正在投递中，无法撤回' };
      }
      if (receipt?.state === 'confirmed') {
        return { ok: false, code: 409, error: '消息已投递，无法撤回' };
      }
      return { ok: false, code: 404, error: '消息不在排队中' };
    }

    if (purpose === 'edit' && !isUserQueueItem(item)) return { ok: false, code: 404, error: '消息不在排队中' };
    const text = extractText(item);
    const withdrawn = this.store.transaction(() => {
      const removed = this.store.receipts.withdraw(sessionId, messageId);
      if (removed && item.meta?.resumeAfterCompact === true && typeof item.meta.resumeBatch === 'string') {
        // 只在这批已解扣、尚未投递的消息内转移；不能唤醒另一轮的新任务。
        const next = this.store.pending(sessionId, true).find(q => q.meta?.resumeBatch === item.meta?.resumeBatch &&
          mutableHold(q) && !this.store.receipts.protectedId(sessionId, q.messageId));
        if (next && !this.store.updatePending(sessionId, next, { ...next, meta: { ...next.meta, resumeAfterCompact: true } })) {
          throw new Error('队列已变更');
        }
      }
      if (removed) this.store.clearEmptyOpening(sessionId);
      return removed;
    });
    if (!withdrawn) {
      return { ok: false, code: 409, error: '消息已开始投递，无法撤回' };
    }

    this.invalidateRecovery(sessionId);
    this.clearItemError(sessionId, messageId);

    const empty = !this.hasPending(sessionId);
    if (empty) {
      this.removeSessionHold(sessionId, 'env');
      this.itemErrors.delete(sessionId);
      this.reraise.delete(sessionId);
      this.onQueueEmpty?.(sessionId);
    }
    this.onQueueChange?.(sessionId);

    // 若撤回的是卡住队列的队首，唤醒后续未暂扣消息继续投递
    if (!empty) this.wakeHead(sessionId);

    return { ok: true, text };
  }

  /** 立即发送指定排队消息；与自动投递共用 准备→同步重查→预留→投递 路径，且不得越过未决或暂扣项。 */
  async sendNow(sessionId: string, messageId: string): Promise<Result> {
    if (!isNonEmptyString(sessionId) || !isNonEmptyString(messageId)) {
      return { ok: false, code: 400, error: '会话或消息编号无效' };
    }
    if (this.disposed) {
      return { ok: false, code: 409, error: '正在关闭' };
    }
    try {
      if (!this.canPump(sessionId)) return { ok: false, code: 409, error: '正在恢复，请稍后' };
      if (this.systemHeads.has(sessionId)) return { ok: false, code: 409, error: '正在投递' };
      if (this.store.receipts.hasPending(sessionId)) {
        return { ok: false, code: 409, error: '上一条消息投递结果未确认，暂时不能立即发送' };
      }
      const queued = (): EngineQueueItem | undefined => {
        const { state, item } = this.store.inputState(sessionId, messageId);
        return state !== 'confirmed' && item && isUserQueueItem(item) ? item : undefined;
      };
      if (!queued()) {
        return { ok: false, code: 404, error: '消息不在排队中' };
      }
      if (this.hasBlockingHold(sessionId, messageId)) {
        return { ok: false, code: 409, error: '队列中有暂扣消息，暂时不能立即发送' };
      }
      if (this.liveEnvNeedsWait(sessionId)) {
        this.recordEnvHoldSync(sessionId);
        return { ok: false, code: 409, error: '队列中有暂扣消息，暂时不能立即发送' };
      }
      this.clearStaleEnvHold(sessionId);
      // 补清会改写消息上的暂扣记录，重新取一次再投
      const target = queued();
      if (!target) {
        return { ok: false, code: 404, error: '消息不在排队中' };
      }

      const token = this.generation(sessionId);
      this.urgentCount.set(sessionId, (this.urgentCount.get(sessionId) ?? 0) + 1);
      let outcome: DeliverResult;
      try {
        outcome = await this.deliverItem(sessionId, target, true);
      } finally {
        const left = (this.urgentCount.get(sessionId) ?? 1) - 1;
        if (this.generations.get(sessionId) !== token) {
          outcome = 'changed';
        } else if (left <= 0) {
          this.urgentCount.delete(sessionId);
          this.endGeneration(sessionId);
          // 最后一个立即发送无论正常返回还是抛错，都按当前状态判断是否唤醒队首（一次事件只试一次，不自动循环）
          this.wakeHead(sessionId);
        } else {
          this.urgentCount.set(sessionId, left);
        }
      }

      if (outcome === 'confirm_persist_failed') {
        return {
          ok: false,
          code: 500,
          error: '消息已经发出，但结果没有保存，重新打开后请确认',
        };
      }
      if (outcome === 'disposed') {
        return { ok: false, code: 409, error: '正在关闭' };
      }

      if (outcome === 'confirmed') {
        return { ok: true };
      }
      if (outcome === 'held') {
        return { ok: false, code: 409, error: '队列中有暂扣消息，暂时不能立即发送' };
      }
      if (outcome === 'blocked') {
        return { ok: false, code: 409, error: '上一条消息投递结果未确认，暂时不能立即发送' };
      }
      if (outcome === 'changed' || outcome === 'skipped') {
        return { ok: false, code: 409, error: '消息状态已变更，无法立即发送' };
      }
      if (outcome === 'reservation_error') {
        return {
          ok: false,
          code: 500,
          error: this.getItemError(sessionId, messageId) ?? '投递预留未能确认落盘，消息未发送，请重试',
        };
      }
      if (outcome === 'unknown') {
        return { ok: false, code: 409, error: '投递结果未确认，请决定重试或放弃' };
      }
      return {
        ok: false,
        code: 409,
        error: this.getItemError(sessionId, messageId) ?? '会话当前无法立即发送',
      };
    } catch (e) {
      const msg = errorText(e);
      this.logger.warn(`[mailbox] 立即发送异常 (${sessionId}/${messageId}):`, msg);
      return { ok: false, code: 500, error: msg };
    }
  }

  /**
   * 撤回、处置、解除暂扣、环境就绪、最后一个立即发送结束后共用的唤醒：队首现在能发就安排投递一次。
   * 状态读取抛错时照样安排，由投递循环重新判断；仍读不出则在队首留下可见原因，不会无理由停住。
   */
  override wakeHead(sessionId: string): void {
    if (this.disposed || !this.pumpReady(sessionId) || (this.urgentCount.get(sessionId) ?? 0) > 0) return;
    try {
      const head = this.store.pending(sessionId, true, 1)[0];
      if (
        !head ||
        this.store.receipts.hasPending(sessionId) ||
        this.hasBlockingHold(sessionId) ||
        this.liveEnvNeedsWait(sessionId)
      ) {
        return;
      }
    } catch (e) {
      this.logger.warn(`[mailbox] 唤醒前读取状态失败，改由投递循环重新判断 (${sessionId}):`, errorText(e));
    }
    const port = this.engines.get(sessionId);
    if (!port) { this.schedulePump(sessionId); return; }
    if (this.scheduled.has(sessionId)) return;
    const token = Symbol();
    this.scheduled.set(sessionId, token);
    void port.serial(async () => {
      if (this.scheduled.get(sessionId) !== token) return;
      this.scheduled.delete(sessionId);
      const current = this.engines.get(sessionId);
      if (current === port) await this.resumeQueue(sessionId, port);
      else if (current) this.wakeHead(sessionId);
    }).catch(error => {
      if (this.scheduled.get(sessionId) === token) this.scheduled.delete(sessionId);
      if (this.engines.get(sessionId) === port) port.warn(error);
    });
  }

  /** 运行层提交开轮事务或失去驱动所有权后，才结束投递中的保护。 */
  override finishAttempt(sessionId: string, attempt: string): void {
    super.finishAttempt(sessionId, attempt);
    this.localAttempts.delete(attempt);
    this.frozenAttempts.delete(attempt);
    if (!this.awaitingStart.delete(attempt) || this.disposed) return;
    this.onQueueChange?.(sessionId);
    this.wakeHead(sessionId);
  }

  /** 对会话施加一种暂扣原因，并将所有未投递项标记为暂扣（可与其它原因叠加）。 */
  async hold(sessionId: string, reason: HoldReason): Promise<void> {
    if (this.disposed || !isNonEmptyString(sessionId) || !HOLD_SET.has(reason)) return;
    this.applyHoldSync(sessionId, reason);
  }

  // 宿主流程跨实例。实例自身结束压缩或排空时，不能撤掉仍由宿主持有的同名扣。
  private readonly flowHolds = new Map<string, Set<HoldReason>>();

  // 流程已结束，但旧回合尚未核实，原 restart 扣只能在核实后补清。新扣不继承此资格。
  private readonly deferredRestart = new WeakSet<Set<HoldReason>>();

  finishDeferredRestart(id: string) {
    const holds = this.sessionHolds.get(id);
    if (holds && this.deferredRestart.has(holds)) this.clearHoldSync(id, 'restart');
  }

  setFlowHolds(id: string, next: Set<HoldReason>, wake = true) {
    if (this.disposed || this.isIsolated(id)) return;
    const previous = this.flowHolds.get(id);
    if (next.size) this.flowHolds.set(id, next);
    else this.flowHolds.delete(id);
    for (const reason of next) if (!previous?.has(reason)) this.applyHoldSync(id, reason);
    if (!previous) return;
    for (const reason of previous) if (!next.has(reason)) {
      const holds = this.sessionHolds.get(id);
      if (reason === 'restart' && holds?.has(reason)) this.deferredRestart.add(holds);
      if (wake) this.releaseSync(id, reason);
      else this.clearHoldSync(id, reason);
    }
  }

  /** 同步写入暂扣（无 await），供 hold 与投递循环发现实时环境未就绪时原子登记 env 暂扣。 */
  applyHoldSync(sessionId: string, reason: HoldReason): void {
    if (this.disposed) return;
    if (itemOnly(reason)) return;
    let changed = false;
    this.store.transaction(() => {
      for (const item of this.store.pending(sessionId, true)) {
        if (!mutableHold(item) || this.store.receipts.protectedId(sessionId, item.messageId)) continue;
        const reasons = normalizeReasons([...readItemHoldReasons(item), reason]);
        const next = withHoldReasons(item, reasons);
        if (!sameItem(item, next)) {
          if (!this.store.updatePending(sessionId, item, next)) throw new Error('队列已变更');
          changed = true;
        }
      }
    });
    if (reason !== 'env') this.invalidateRecovery(sessionId);
    this.addSessionHold(sessionId, reason);
    if (changed) this.onQueueChange?.(sessionId);
  }

  private recordEnvHoldSync(sessionId: string): void {
    this.applyHoldSync(sessionId, 'env');
  }

  /** 解除一种暂扣原因；只有当全部暂扣原因都解除且无未决投递时，才按原顺序异步投递。 */
  async release(sessionId: string, reason: HoldReason): Promise<void> {
    if (this.disposed || !isNonEmptyString(sessionId) || !HOLD_SET.has(reason)) return;
    if (!itemOnly(reason)) this.releaseSync(sessionId, reason);
  }

  /** 打开会话时同步清理遗留压缩；无压缩时不能重入正在准备的队首。 */
  finishCompact(id: string, resumeQueued = false) {
    if (this.disposed || (!this.sessionHolds.get(id)?.has('compact') && !this.recordedHoldReasons(id).includes('compact'))) return;
    this.releaseSync(id, 'compact', resumeQueued);
  }

  releaseSync(sessionId: string, reason: HoldReason, resumeQueued = false): void {
    if (this.disposed) return;
    this.clearHoldSync(sessionId, reason, resumeQueued);
    // SQLite 已提交，唤醒失败不能伪装成解扣回滚。
    try { this.wakeHead(sessionId); }
    catch (error) { console.warn('[mailbox] 解扣后唤醒失败', error); }
  }

  /** 实时环境已就绪而 env 记录还在（就绪通知里没清成功）时补清；调用前必须已确认环境就绪。 */
  private clearStaleEnvHold(sessionId: string): void {
    if (this.recordedHoldReasons(sessionId).includes('env')) this.clearHoldSync(sessionId, 'env');
  }

  /** 只清掉一种暂扣记录，不安排投递 */
  clearHoldSync(sessionId: string, reason: HoldReason, resumeQueued = false): void {
    if (this.flowHolds.get(sessionId)?.has(reason)) return;
    const remainingSessionHolds = new Set(this.sessionHolds.get(sessionId));
    remainingSessionHolds.delete(reason);
    const resumeBatch = resumeQueued && reason === 'compact' ? randomUUID() : undefined;
    let changed = false;

    this.store.transaction(() => {
      for (const item of this.store.pending(sessionId, true)) {
        if (!mutableHold(item) || this.store.receipts.protectedId(sessionId, item.messageId)) continue;
        const nextReasons = new Set<HoldReason>(readItemHoldReasons(item));
        if (!nextReasons.has(reason)) continue;
        nextReasons.delete(reason);
        for (const r of remainingSessionHolds) nextReasons.add(r);
        let next = withHoldReasons(item, nextReasons);
        // 与解扣同事务绑定到原件，重启和投递重试仍保留；撤回消息不会污染下一轮。
        const part = item.content[0];
        if (resumeBatch && !nextReasons.has('imported') && item.source !== 'system' && !item.meta?.auto &&
            item.content.length === 1 && part?.type === 'text' && !part.text.trimStart().startsWith('/') &&
            item.meta?.displayText === undefined && !item.meta?.compactInject && !item.meta?.legacyReply) {
          const meta = { ...next.meta, resumeBatch };
          next = { ...next, meta: resumeQueued ? { ...meta, resumeAfterCompact: true } : meta };
          resumeQueued = false;
        }
        if (!sameItem(item, next)) {
          if (!this.store.updatePending(sessionId, item, next)) throw new Error('队列已变更');
          changed = true;
        }
      }
    });
    this.removeSessionHold(sessionId, reason);

    if (changed) {
      try { this.onQueueChange?.(sessionId); }
      catch (error) { console.warn('[mailbox] 解扣后通知失败', error); }
    }
  }

  /** 运行层持有串行权和外层写事务，按捕获的 attempt 处置。补记后失配必须回滚整个事务。 */
  settleAttempt(id: string, attempt: string, action: DeliveryChoice, adopt: () => void) {
    if (this.disposed || this.isDelivering(attempt)) return false;
    if (action === 'confirm') adopt();
    const result = this.store.receipts.resolve(id, attempt, action);
    if (!result && action === 'confirm') throw fault('CONFLICT', '未决投递状态已变更');
    return result;
  }

  /** 已授权的 EOF 只有移除排队原件时才刷新 Session；在途预留仍由投递方结清。 */
  completeDelegateResult(id: string, resultId: string): void {
    this.store.receipts.lifecycle.complete(id, resultId, () => this.publishSettlement(id, [resultId]));
  }

  publishSettlement(id: string, keys: readonly string[]) {
    for (const key of keys) this.clearItemError(id, key);
    this.onQueueChange?.(id);
  }

  /**
   * 投递结果不明时由用户决定处置：
   * - confirm：确认已送达，结清回执并解除阻塞
   * - discard：放弃该条，结清回执并解除阻塞
   * - resend：换新编号原地保留原顺序（旧编号留墓碑继续去重），有运行层时由宿主决定是否续投
   */
  async resolve(
    sessionId: string,
    messageId: string,
    choice: 'resend' | 'discard' | 'confirm',
  ): Promise<Result> {
    if (!isNonEmptyString(sessionId) || !isNonEmptyString(messageId)) {
      return { ok: false, code: 400, error: '会话或消息编号无效' };
    }
    if (this.disposed) {
      return { ok: false, code: 409, error: '正在关闭' };
    }
    if (this.blocksOrdinary(sessionId)) return { ok: false, code: 409, error: this.sessionError(sessionId) ?? '暂不可处置' };
    const blocked = this.store.receipts.blocked(sessionId);
    const hit = blocked.find((entry) => entry.item.messageId === messageId);
    if (!hit) {
      return { ok: false, code: 404, error: '找不到该未决投递记录' };
    }
    if (this.isDelivering(hit.attempt)) {
      return { ok: false, code: 409, error: '正在投递，请稍后' };
    }

    // 有运行层的宿主必须由 Session 核对实例、补记中断轮，不能仅修改回执。
    if (this.runtime) return await this.runtime.resolve(sessionId, messageId, choice)
      ? { ok: true } : { ok: false, code: 409, error: '会话或未决投递状态已变更' };
    const resolved = this.store.receipts.resolve(sessionId, hit.attempt, choice);
    if (resolved === false) {
      return { ok: false, code: 409, error: '未决投递状态已变更，无法处理' };
    }

    this.publishSettlement(sessionId, blocked.filter(row => row.attempt === hit.attempt).map(row => row.item.messageId));

    // 落库后只安排异步投递，不等待投递完成
    this.wakeHead(sessionId);

    return { ok: true };
  }

  /** 启动时一次性导入旧 `<stateDir>/queues/*.json` 到 `inputs`，成功后改名为 `.imported`，坏文件原样保留。 */
  importLegacyQueues(queuesDir: string, options?: LegacyImportOptions): LegacyImportReport {
    return importQueues(queuesDir, options, this.store, this.logger, this.now, withHoldReasons);
  }

  migrateLegacySends(isolate: (id: string, error: unknown) => void = (_, error) => { throw error; },
      allowed?: (id: string) => boolean) {
    return migrateSends(this.store, isolate, m => {
      const id = m.sessionId;
      const original = m.opening!;
      const record = this.store.get(id);
      const bound = record?.cwd && record.account?.machine && record.account.type && record.account.accountId
        ? { cwd: record.cwd, engine: record.account.type, machine: record.account.machine, accountId: record.account.accountId }
        : this.opening(id);
      const item = this.inputItem(m);
      if (!bound) this.ensureOpening(m, item.at);
      const changed = bound && ((['cwd', 'engine', 'machine', 'accountId'] as const).some(k => original[k] !== bound[k])
        || ('isNew' in bound && bound.isNew !== original.isNew));
      this.store.enqueue(id, changed ? withHoldReasons(item, ['binding']) : item);
    }, allowed);
  }

  /** 等待该会话当前正在进行的后台投递循环结束（测试和关闭排空用）。 */
  async whenIdle(sessionId: string): Promise<void> {
    let prev: Promise<void> | undefined;
    while (this.pumping.has(sessionId)) {
      const cur = this.pumping.get(sessionId);
      if (!cur) break;
      if (cur === prev) {
        throw new Error(`pumping 状态未清理 (${sessionId})`);
      }
      prev = cur;
      try {
        await cur;
      } catch {
        // 即使内部循环抛错，whenIdle 也必须正常结束
      }
    }
  }

  /** 主动触发一次按顺序投递（如回合结束、启动恢复、人工重试）。 */
  async pump(sessionId: string): Promise<void> {
    await this.ensurePump(sessionId, false);
  }

  private schedulePump(sessionId: string): void {
    void this.ensurePump(sessionId, true);
  }

  /** 统一泵送启动入口：任何提前返回或异常都在 try/finally 内清理 pumping，避免 whenIdle 死循环。 */
  private ensurePump(sessionId: string, deferStart: boolean): Promise<void> {
    if (this.disposed || !this.pumpReady(sessionId)) return this.pumping.get(sessionId) ?? Promise.resolve();
    if (this.systemHeads.has(sessionId)) {
      this.afterSystem.set(sessionId, () => this.wakeHead(sessionId));
      return Promise.resolve();
    }
    const existing = this.pumping.get(sessionId);
    if (existing) {
      this.pumpAgain.add(sessionId);
      return existing;
    }

    const token = this.generation(sessionId);
    const current = () => this.generations.get(sessionId) === token;
    const run = (async () => {
      try {
        if (deferStart) {
          await Promise.resolve();
        }
        if (this.disposed || !current()) return;
        do {
          this.pumpAgain.delete(sessionId);
          await this.pumpLoop(sessionId, current);
        } while (current() && this.pumpAgain.has(sessionId) && !this.disposed);
      } catch (e) {
        if (!current()) return;
        const msg = errorText(e);
        this.logger.warn(`[mailbox] 投递循环异常 (${sessionId}):`, msg);
        this.markHeadStopped(sessionId, msg);
      } finally {
        if (current()) {
          this.pumping.delete(sessionId);
          this.endGeneration(sessionId);
        }
      }
    })();
    this.pumping.set(sessionId, run);
    return run;
  }

  /** 投递循环异常中断后给队首留下可见原因，避免消息无理由停住 */
  private markHeadStopped(sessionId: string, error: string): void {
    if (this.disposed) return;
    try {
      const head = this.store.pending(sessionId, true, 1)[0];
      if (!head || this.getItemError(sessionId, head.messageId)) return;
      this.setItemError(sessionId, head.messageId, error);
      this.onQueueChange?.(sessionId);
    } catch (e) {
      this.logger.warn(`[mailbox] 记录队首停住原因失败 (${sessionId}):`, errorText(e));
    }
  }

  private async pumpLoop(sessionId: string, current: () => boolean): Promise<void> {
    let noProgressRetries = 0;
    const maxNoProgressRetries = 1;

    while (true) {
      if (this.disposed) return;
      if ((this.urgentCount.get(sessionId) ?? 0) > 0) return;
      if (this.store.receipts.hasPending(sessionId)) return;
      if (this.hasBlockingHold(sessionId)) return;
      if (this.liveEnvNeedsWait(sessionId)) {
        // 同步记下 env 暂扣（无 await），保证后续环境就绪通知一定能找到并唤醒本会话
        this.recordEnvHoldSync(sessionId);
        return;
      }
      this.clearStaleEnvHold(sessionId);

      const head = this.store.pending(sessionId, true, 1)[0];
      if (!head) return;

      // 队首仍被暂扣时严禁越过投递后续消息
      if (readItemHoldReasons(head).length > 0) return;

      const outcome = await this.deliverItem(sessionId, head, false);
      if (!current()) return;
      if (outcome === 'confirmed') {
        noProgressRetries = 0;
        continue;
      }
      if (outcome === 'changed') {
        const nextHead = this.store.pending(sessionId, true, 1)[0];
        if (!nextHead || nextHead.messageId !== head.messageId || !sameItem(nextHead, head)) {
          noProgressRetries = 0;
          continue;
        }
        if (++noProgressRetries > maxNoProgressRetries) return;
        continue;
      }
      if (outcome === 'busy') {
        // 队首是 later（queue）且会话正忙时，按顺序找后面第一条未暂扣的 next（steer）试一次；
        // 遇暂扣项停止，遵循 session.ts 不得越过暂扣项插话的规则。
        if (head.mode !== 'steer') {
          const steerCandidate = this.findFirstSteerCandidate(this.store.pending(sessionId, true), 1);
          if (steerCandidate) {
            const steerOutcome = await this.deliverItem(sessionId, steerCandidate, false);
            if (!current()) return;
            if (steerOutcome === 'confirmed') {
              noProgressRetries = 0;
              continue;
            }
            if (steerOutcome === 'changed') {
              const after = this.store.pending(sessionId, true);
              const afterHead = after[0];
              const afterCandidate = after.find((e) => e.messageId === steerCandidate.messageId);
              const progressed =
                !afterHead ||
                afterHead.messageId !== head.messageId ||
                !sameItem(afterHead, head) ||
                !afterCandidate ||
                !sameItem(afterCandidate, steerCandidate);
              if (progressed) {
                noProgressRetries = 0;
                continue;
              }
              // 无实际进展时（例如候选返回 ready(prompt)），同一轮最多重试队首一次，仍 busy 则停下等回合结束
              if (++noProgressRetries > maxNoProgressRetries) return;
              continue;
            }
            if (steerOutcome === 'skipped') {
              const stillSame = this.store.pending(sessionId, true).find((e) => e.messageId === steerCandidate.messageId);
              if (stillSame && sameItem(stillSame, steerCandidate)) {
                const reason = '消息无法预留投递（可能因会话绑定已变更），已暂停投递';
                this.setItemError(sessionId, steerCandidate.messageId, reason);
                this.onQueueChange?.(sessionId);
                this.onDeliveryDeferred?.(sessionId, steerCandidate.messageId, reason);
                return;
              }
              noProgressRetries = 0;
              continue;
            }
          }
        }
        return;
      }
      if (outcome === 'skipped') {
        // 仅当队首确实发生变化（如并发撤回）才继续；否则停止本轮并通知上层，避免微任务死循环
        const nextHead = this.store.pending(sessionId, true, 1)[0];
        if (nextHead && nextHead.messageId === head.messageId && sameItem(nextHead, head)) {
          const reason = '消息无法预留投递（可能因会话绑定已变更），已暂停投递';
          this.setItemError(sessionId, head.messageId, reason);
          this.onQueueChange?.(sessionId);
          this.onDeliveryDeferred?.(sessionId, head.messageId, reason);
          return;
        }
        noProgressRetries = 0;
        continue;
      }
      // deferred / unknown / reservation_error / held / blocked / disposed / yield_urgent / confirm_persist_failed 均暂停本轮循环
      return;
    }
  }

  private findFirstSteerCandidate(items: readonly EngineQueueItem[], startIndex: number): EngineQueueItem | undefined {
    for (let i = startIndex; i < items.length; i++) {
      const entry = items[i]!;
      if (readItemHoldReasons(entry).length > 0) return undefined;
      if (entry.mode === 'steer') return entry;
    }
    return undefined;
  }

  /**
   * 统一投递路径（自动投递与 sendNow 共用）：准备 → 同步重查（无 await）→ 预留 → 投递 → 结清回执。
   */
  private async deliverItem(
    sessionId: string,
    item: EngineQueueItem,
    urgent: boolean,
  ): Promise<DeliverResult> {
    if (this.disposed) return 'disposed';

    if (this.systemHeads.has(sessionId) || !this.authorizedItem(sessionId, item)) return 'blocked';
    const owner = this.deliveryGuard?.(sessionId);
    try { return await this.deliverOwned(sessionId, item, urgent, owner); }
    finally { owner?.release(); }
  }

  private async deliverOwned(sessionId: string, item: EngineQueueItem, urgent: boolean,
    owner: ReturnType<NonNullable<MailboxDeps['deliveryGuard']>>): Promise<DeliverResult> {
    // 建行也沿用原票，不得跨准备窗口重签。
    // 1. 准备会话与引擎（不发送、不占用消息）
    let prepared: DeliveryPrepared;
    const token = this.generations.get(sessionId);
    const guard = owner?.current;
    const preparation = Symbol();
    this.preparing.set(sessionId, preparation);
    try {
      prepared = await this.delivery.prepare(sessionId, item, owner ? { urgent, bind: owner.bind } : urgent ? { urgent: true } : undefined);
      if (this.generations.get(sessionId) !== token) return 'disposed';
      if (prepared.status === 'ready') checkBoundOpening(this.store, sessionId, item);
    } catch (e) {
      const msg = errorText(e);
      prepared = { status: 'deferred', error: msg, cause: e };
    } finally {
      if (this.preparing.get(sessionId) === preparation) this.preparing.delete(sessionId);
    }
    if (this.generations.get(sessionId) !== token) return 'disposed';

    if (this.disposed) return 'disposed';
    // 队首原件可能被反复唤醒；相同原因沿用本次进程的快照，不重复推送。
    const again = this.reraise.get(sessionId) === item.messageId && this.reraise.delete(sessionId);
    if (!again && prepared.status === 'deferred' && prepared.error && !prepared.holdReason &&
        this.getItemError(sessionId, item.messageId) === prepared.error) {
      return this.isStillPending(sessionId, item.messageId) ? 'deferred' : 'changed';
    }
    if (!urgent || prepared.status !== 'ready') this.clearItemError(sessionId, item.messageId);
    if (prepared.status === 'busy') {
      return 'busy';
    }
    if (prepared.status === 'deferred') {
      const applied = this.applyDeferredState(sessionId, item.messageId, prepared.error, prepared.holdReason, prepared.cause, guard);
      return applied ? 'deferred' : 'changed';
    }

    // 2. 同步重查（到 reserve 之间严禁出现 await）
    if (this.disposed) return 'disposed';
    if (!urgent && (this.urgentCount.get(sessionId) ?? 0) > 0) return 'yield_urgent';
    if (this.store.receipts.hasPending(sessionId)) return 'blocked';
    if (this.hasBlockingHold(sessionId, urgent ? item.messageId : undefined)) return 'held';
    if (this.liveEnvNeedsWait(sessionId)) {
      this.recordEnvHoldSync(sessionId);
      return 'held';
    }
    this.clearStaleEnvHold(sessionId);

    const promptHead = !urgent && prepared.reservation.kind === 'prompt';
    const current = promptHead ? this.store.pending(sessionId, true, 1)[0]
      : this.store.inputState(sessionId, item.messageId).item;
    if (!current || !sameItem(current, item)) {
      return 'changed';
    }
    if (readItemHoldReasons(current).some(r => !urgent || r !== 'binding')) {
      return 'held';
    }
    if (!urgent && !promptHead && this.store.hasHeldThrough(sessionId, item.messageId)) return 'held';

    // 绑定摘要必须在准备完成之后读取；仍无绑定时禁止做无绑定预留
    const binding = bindingOf(this.store, sessionId);
    if (!binding) {
      const reason = '会话准备完成但缺少账号或工作目录绑定，已暂停投递';
      this.setItemError(sessionId, item.messageId, reason);
      this.onQueueChange?.(sessionId);
      this.onDeliveryDeferred?.(sessionId, item.messageId, reason, undefined, guard);
      return 'deferred';
    }

    // 3. 预留回执（同步）
    const attempt = randomUUID();
    const res = prepared.reservation;
    const checkQueue = () => {
      if (this.generations.get(sessionId) !== token || !this.authorizedItem(sessionId, item)) return false;
      if (!promptHead) return !this.hasBlockingHold(sessionId, item.messageId);
      const head = this.store.pending(sessionId, true, 1)[0];
      return !!head && sameItem(head, item);
    };
    let claim: DeliveryClaim | false;
    try {
      claim =
        res.kind === 'steer'
          ? this.store.receipts.reserve(sessionId, attempt, [item], 'steer', {
              steerOwner: res.steerOwner,
              steerTurnId: res.steerTurnId,
              binding, checkQueue,
            })
          : this.store.receipts.reserve(sessionId, attempt, [item], 'prompt', { binding, checkQueue,
              bindingConsent: urgent && readItemHoldReasons(item).includes('binding') ? item : undefined });
    } catch (e) {
      const msg = errorText(e);
      this.logger.warn(`[mailbox] 投递预留落盘失败 (${sessionId}/${item.messageId}):`, msg);
      this.setItemError(sessionId, item.messageId, msg);
      this.onQueueChange?.(sessionId);
      this.onDeliveryDeferred?.(sessionId, item.messageId, msg, e, guard);
      return 'reservation_error';
    }
    if (!claim) return 'skipped';
    // 主动重发未通过绑定复核时保留原提示，避免下一次唤醒重复通知。
    if (urgent) this.clearItemError(sessionId, item.messageId);

    // 4. 投递并结清回执（已在途投递即使期间 dispose 也要正常结清）
    this.activeDeliveries.add(claim.attempt);
    this.onQueueChange?.(sessionId);

    if (this.generations.get(sessionId) !== token) {
      this.activeDeliveries.delete(claim.attempt);
      return 'disposed';
    }
    // 队列通知可重入。驱动尚未调用，只撤销自己的预留，原消息留队。
    let authorized = false;
    try {
      authorized = this.authorizedItem(sessionId, item);
    } finally {
      if (!authorized) {
        this.activeDeliveries.delete(claim.attempt);
        try {
          if (!this.store.receipts.release(claim) && this.store.receipts.hasPending(sessionId, claim.attempt)) {
            this.onDeliveryUnknown?.(sessionId, item.messageId, '投递前授权已失效，预留仍待核对', guard);
          }
        } finally { this.onQueueChange?.(sessionId); }
      }
    }
    if (!authorized) return 'blocked';
    let outcome: DeliveryOutcome;
    try {
      outcome = await this.dispatch(sessionId, claim, { item, urgent });
    } catch (e) {
      const msg = errorText(e);
      outcome = { status: 'unknown', error: msg };
    }

    if (this.generations.get(sessionId) !== token) {
      this.activeDeliveries.delete(claim.attempt);
      // 驱动先退出会 detach。只通知仍被同一预留阻塞的原件，不结清、不接管新代次。
      if (!this.disposed && (outcome.status === 'unknown' || outcome.status === 'awaiting') &&
          !this.isDelivering(claim.attempt) && this.store.receipts.blocked(sessionId)[0]?.attempt === claim.attempt) {
        this.onQueueChange?.(sessionId);
        this.onDeliveryUnknown?.(sessionId, item.messageId, outcome.status === 'unknown' ? outcome.error : undefined, guard);
      }
      return 'disposed';
    }
    if (outcome.status === 'awaiting') {
      // 驱动接收不等于开轮。同一进程仍可能补报，期间不能显示成未决供用户重投。
      this.activeDeliveries.delete(claim.attempt);
      if (this.isDelivering(claim.attempt)) {
        this.awaitingStart.set(claim.attempt, sessionId);
        return 'confirmed';
      }
      // 驱动退出可能早于异步返回，不能等待已经发生过的 finishAttempt。
      this.onQueueChange?.(sessionId);
      if (this.store.receipts.settledBy(sessionId, item.messageId, claim.attempt)) return 'confirmed';
      this.onDeliveryUnknown?.(sessionId, item.messageId, undefined, guard);
      return 'unknown';
    }
    if (outcome.status === 'confirmed') {
      let persisted = false;
      try {
        // 开轮事务已结清时不再写；若其他连接在检查和写入之间抢先结清，再核对一次。
        const settled = () => this.store.receipts.settledBy(sessionId, item.messageId, claim.attempt);
        persisted = settled() || this.store.receipts.confirm(claim, id => this.store.acknowledge(sessionId, id)) || settled();
        if (!persisted) {
          this.logger.warn(`[mailbox] 确认投递回执失败 (${sessionId}/${item.messageId})`);
        }
      } catch (e) {
        this.logger.warn(
          `[mailbox] 结清已确认回执失败（可能数据库已关闭）(${sessionId}/${item.messageId}):`,
          errorText(e),
        );
      } finally {
        this.activeDeliveries.delete(claim.attempt);
      }
      this.clearItemError(sessionId, item.messageId);
      this.onQueueChange?.(sessionId);
      return persisted ? 'confirmed' : 'confirm_persist_failed';
    }

    if (outcome.status === 'deferred') {
      try {
        this.store.receipts.release(claim);
      } catch (e) {
        this.logger.warn(
          `[mailbox] 释放延迟投递回执失败（可能数据库已关闭）(${sessionId}/${item.messageId}):`,
          errorText(e),
        );
      } finally {
        this.activeDeliveries.delete(claim.attempt);
      }
      this.applyDeferredState(sessionId, item.messageId, outcome.error, outcome.holdReason, outcome.cause, guard);
      return 'deferred';
    }

    // status === 'unknown'：移出 activeDeliveries 后再通知上层，此时允许用户 resolve
    this.activeDeliveries.delete(claim.attempt);
    this.onQueueChange?.(sessionId);
    this.onDeliveryUnknown?.(sessionId, item.messageId, outcome.error, guard);
    return 'unknown';
  }

  private isStillPending(sessionId: string, messageId: string): boolean {
    try {
      const row = this.store.inputState(sessionId, messageId);
      return !!row.item && row.state !== 'confirmed';
    } catch {
      return false;
    }
  }

  /**
   * 写入 deferred 状态前重新核对消息仍在队列且编号一致；若未提供 error 或 holdReason，
   * 当时环境未就绪则记 env 暂扣，否则写入默认错误，保证队首停住必有可见理由。
   */
  private applyDeferredState(
    sessionId: string,
    messageId: string,
    rawError?: string,
    rawHold?: HoldReason,
    cause?: unknown,
    current?: () => boolean,
  ): boolean {
    if (!this.isStillPending(sessionId, messageId)) return false;

    let error = isNonEmptyString(rawError) ? rawError : undefined;
    let holdReason = rawHold && HOLD_SET.has(rawHold) ? rawHold : undefined;

    if (!error && !holdReason) {
      if (this.liveEnvNeedsWait(sessionId)) {
        holdReason = 'env';
      } else {
        error = '暂时发不出去，请重试';
      }
    }

    if (error) this.setItemError(sessionId, messageId, error);
    if (holdReason && !this.disposed) {
      try {
        this.applyHoldSync(sessionId, holdReason);
      } catch (e) {
        this.logger.warn(`[mailbox] 写入延迟暂扣失败 (${sessionId}/${messageId}):`, errorText(e));
      }
    } else {
      this.onQueueChange?.(sessionId);
    }
    this.onDeliveryDeferred?.(sessionId, messageId, error, cause, current);
    return true;
  }

  private setItemError(sessionId: string, messageId: string, error: string): void {
    let map = this.itemErrors.get(sessionId);
    if (!map) {
      map = new Map<string, string>();
      this.itemErrors.set(sessionId, map);
    }
    map.set(messageId, error);
  }

  private clearItemError(sessionId: string, messageId: string): void {
    if (this.reraise.get(sessionId) === messageId) this.reraise.delete(sessionId);
    const map = this.itemErrors.get(sessionId);
    if (!map) return;
    map.delete(messageId);
    if (map.size === 0) this.itemErrors.delete(sessionId);
  }

  private getItemError(sessionId: string, messageId: string): string | undefined {
    return this.itemErrors.get(sessionId)?.get(messageId);
  }

  private addSessionHold(sessionId: string, reason: HoldReason): void {
    let set = this.sessionHolds.get(sessionId);
    if (!set) {
      set = new Set<HoldReason>();
      this.sessionHolds.set(sessionId, set);
    }
    if (reason === 'restart') this.deferredRestart.delete(set);
    set.add(reason);
  }

  private removeSessionHold(sessionId: string, reason: HoldReason): void {
    const set = this.sessionHolds.get(sessionId);
    if (!set) return;
    if (reason === 'restart') this.deferredRestart.delete(set);
    set.delete(reason);
    if (set.size === 0) this.sessionHolds.delete(sessionId);
  }
}
