import { randomUUID } from 'node:crypto';
import type { CosyeeUserEvent, EngineQueueItem, QueueItem, QueueMode, SendResult, SessionConfig } from '@cosyee/shared';
import type { DeliveryChoice, DeliveryClaim, DeliveryOrigin } from './deliveryReceipts.js';
import type { OpeningLookup, Store } from './store.js';
import { fault } from '../contract.js';

/** 引擎命令已持有串行权，不能再次排入同一条串行链。 */
export interface EnginePort {
  binding: string;
  write(work: () => void): void;
  serial(work: () => Promise<void>): Promise<void>;
  valid(): boolean;
  warn(error: unknown): void;
  prepare(item: EngineQueueItem, urgent: boolean): Promise<{
    ready(): boolean;
    steer?: { steerOwner: string; steerTurnId: string };
    deliver(claim: DeliveryClaim, direct: boolean): Promise<SendResult>;
  } | undefined>;
}

/** 裸引擎和宿主信箱共用同一个预留通道。运行层不依赖宿主的消息协议。 */
export abstract class DeliveryLane {
  // 仅本机宿主能传入回退开始时的名单，不接受外部 invoke 的同名字段。
  static readonly rewindIds = Symbol('rewindIds');
  static rewindRequest(messageId: string, discard?: string[], interrupt?: boolean) {
    return { messageId, interrupt, [DeliveryLane.rewindIds]: discard };
  }
  protected readonly activeDeliveries = new Set<string>();
  protected readonly urgentCount = new Map<string, number>();
  protected readonly systemHeads = new Map<string, symbol>();
  protected readonly preparing = new Map<string, symbol>();
  protected disposed = false;

  constructor(protected readonly store: Store, private readonly wait?: (id: string, openingOf: OpeningLookup) => boolean) {}

  dispose() { this.disposed = true; }

  abstract wakeHead(sessionId: string): void;
  abstract accept(message: { sessionId: string; messageId: string; text: string; mode: QueueMode;
    config?: SessionConfig; origin?: CosyeeUserEvent['origin']; source?: CosyeeUserEvent['source']; auto?: true; external?: boolean
  }): Promise<{ duplicate: boolean }>;
  abstract submit(id: string, item: EngineQueueItem, port: EnginePort, onlyTurn: boolean | 'compact', retry?: string): Promise<SendResult>;
  abstract sendQueued(id: string, messageId: string, port: EnginePort): Promise<SendResult>;
  abstract cancel(id: string, messageId: string, purpose?: 'edit' | 'stop'): Promise<{ ok: boolean; text?: string }>;
  abstract sendNow(id: string, messageId: string): Promise<{ ok: boolean; error?: string }>;
  abstract queue(id: string): QueueItem[];
  abstract hasPending(id: string): boolean;
  abstract resolve(id: string, messageId: string, choice: DeliveryChoice): Promise<{ ok: boolean }>;
  abstract settleAttempt(id: string, attempt: string, action: DeliveryChoice, adopt: () => void): EngineQueueItem[] | false;
  abstract publishSettlement(id: string, keys: readonly string[]): void;
  abstract applyHoldSync(id: string, reason: 'compact' | 'restart' | 'switch' | 'handoff'): void;
  abstract releaseSync(id: string, reason: 'compact' | 'restart' | 'switch' | 'handoff'): void;
  abstract resumeQueue(id: string, port: EnginePort): Promise<void>;
  abstract invalidateRecovery(id: string): void;
  abstract isolate(id: string): void;
  abstract blocksOrdinary(id: string): boolean;
  abstract isIsolated(id: string): boolean;
  abstract hold(id: string, reason: 'compact' | 'restart' | 'switch' | 'handoff'): Promise<void>;
  abstract release(id: string, reason: 'compact' | 'restart' | 'switch' | 'handoff'): Promise<void>;
  abstract clearHoldSync(id: string, reason: 'compact'): void;
  abstract finishCompact(id: string, resumeQueued?: boolean): void;
  protected abstract releaseResumeTail(id: string): boolean;
  abstract recoveryPermit(id: string, instance: () => unknown): (() => boolean) | undefined;
  abstract detach(id: string): void;
  abstract holdReasons(id: string): readonly string[];
  runtime?: {
    refresh(id: string): void;
    resolve(id: string, key: string, choice: DeliveryChoice): Promise<boolean>;
  };
  /** 在回退事务内调用，提交后再公布结果。 */
  abstract discardInputs(sessionId: string, discard: readonly string[]): () => void;
  abstract projection(sessionId: string, options?: {
    confirmed?: DeliveryClaim; frozen?: string; consumed?: ReadonlySet<string>;
  }): {
    queue: EngineQueueItem[];
    unknown: Map<string, { attempt: string; item: EngineQueueItem }>;
    unsent?: Map<string, string>;
  };

  // 同进程另一个连接冷读到的占用也可能仍在驱动中。这里只否决处置，身份核验仍在库中完成。
  private static readonly liveAttempts = new Set<string>();

  beginAttempt(attempt: string) { DeliveryLane.liveAttempts.add(attempt); }
  isDelivering(attempt: string) { return this.activeDeliveries.has(attempt) || DeliveryLane.liveAttempts.has(attempt); }
  finishAttempt(_sessionId: string, attempt: string): void {
    DeliveryLane.liveAttempts.delete(attempt);
  }

  protected liveEnvNeedsWait(id: string, openingOf: OpeningLookup = s => this.store.opening(s)) {
    return this.wait?.(id, openingOf) ?? false;
  }

  /** 仅主会话宿主安装；裸引擎不依赖宿主的旧记录。 */
  legacyGuard?: (id: string) => () => boolean;
  protected legacyAllowed(id: string) { return this.legacyGuard?.(id)() ?? true; }

  protected canPump(_id: string): boolean { return true; }
  protected canStartSystem(_id: string): boolean { return true; }

  protected readonly afterSystem = new Map<string, () => void>();

  /** 只接受本机控制流程的显式授权。来源字段本身不代表授权。 */
  async deliverSystemHead<T, R>(sessionId: string, item: EngineQueueItem, options: {
    origin: DeliveryOrigin; ready: (prepared?: T) => boolean; separateTail?: boolean;
    prepare: () => Promise<T | undefined>;
    deliverReserved: (prepared: T, claim: DeliveryClaim, batch: EngineQueueItem[]) => Promise<R>;
    binding: string;
  }): Promise<R | undefined> {
    const permit = this.legacyGuard?.(sessionId);
    if (permit && !permit()) return;
    if (!this.canStartSystem(sessionId)) throw fault('CONFLICT', '正在恢复，请稍后');
    const available = () => !this.disposed && this.canStartSystem(sessionId) && !this.preparing.has(sessionId) && !this.urgentCount.has(sessionId)
      && !this.liveEnvNeedsWait(sessionId);
    // 首次检查挡住已有未决；准备前再核对同步重入。准备返回后由预留写锁的 NOT EXISTS 判定。
    if (this.systemHeads.has(sessionId) || !available() || this.store.receipts.hasPending(sessionId)) return;
    const token = Symbol();
    this.systemHeads.set(sessionId, token);
    let claim: DeliveryClaim | false = false;
    try {
      if (!options.ready() || !available() || this.store.receipts.hasPending(sessionId)) return;
      // 只授权准备开始时的完整批次；预留写锁内再核对顺序及原文。
      const tail = options.origin.kind === 'interrupted' ? this.store.deliveryPrefix(sessionId, -1) : [];
      const separate = options.origin.kind === 'interrupted' && options.separateTail;
      const batch = separate ? [] : tail;
      const prepared = await options.prepare();
      if (this.systemHeads.get(sessionId) !== token || prepared === undefined || !available() || !options.ready(prepared) || !available()
          || this.systemHeads.get(sessionId) !== token) return;
      if (permit && !permit()) return;
      claim = this.store.receipts.reserve(sessionId, randomUUID(), [item, ...batch], 'prompt', {
        origin: options.origin, binding: options.binding, separateTail: separate ? tail : undefined,
        checkQueue: () => (!permit || permit()) && (options.origin.kind !== 'interrupted' || (separate ? this.releaseResumeTail(sessionId)
          : !this.holdReasons(sessionId).some(r => r !== 'compact' && r !== 'restart'))),
      });
      if (!claim) return;
      this.activeDeliveries.add(claim.attempt);
      return await options.deliverReserved(prepared, claim, batch);
    } finally {
      if (claim) this.activeDeliveries.delete(claim.attempt);
      if (this.systemHeads.get(sessionId) === token) {
        this.systemHeads.delete(sessionId);
        const wake = this.afterSystem.get(sessionId);
        this.afterSystem.delete(sessionId);
        wake?.();
      }
    }
  }
}
