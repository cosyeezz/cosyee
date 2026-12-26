import { randomUUID } from 'node:crypto';
import type { EngineQueueItem } from '@cosyee/shared';
import type { DeliveryClaim, DeliveryOrigin } from './deliveryReceipts.js';
import type { Store } from './store.js';
import { fault } from '../contract.js';

/** 裸引擎和宿主信箱共用同一个预留通道。运行层不依赖宿主的消息协议。 */
export abstract class DeliveryLane {
  protected readonly activeDeliveries = new Set<string>();
  protected readonly urgentCount = new Map<string, number>();
  protected readonly systemHeads = new Map<string, symbol>();
  protected readonly preparing = new Map<string, symbol>();
  protected disposed = false;

  constructor(protected readonly store: Store, private readonly wait?: (id: string) => boolean) {}

  dispose() { this.disposed = true; }

  abstract wakeHead(sessionId: string): void;
  /** 在回退事务内调用，提交后再公布结果。 */
  abstract discardInputs(sessionId: string): () => void;
  abstract projection(sessionId: string): {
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

  protected liveEnvNeedsWait(id: string) { return this.wait?.(id) ?? false; }

  protected canPump(_id: string): boolean { return true; }
  protected canStartSystem(): boolean { return true; }

  protected readonly afterSystem = new Map<string, () => void>();

  /** 冷恢复和换代后的续发资格只授权调用时的队首，不授权后来补进的消息。 */
  async pumpHead<T>(id: string, port: {
    items: () => readonly EngineQueueItem[];
    persistent: boolean;
    binding: string;
    allowed: (item: EngineQueueItem, prepared?: T) => boolean;
    prepare: (item: EngineQueueItem) => Promise<T | undefined>;
    deliver: (item: EngineQueueItem, prepared: T, claim?: DeliveryClaim) => Promise<unknown>;
  }) {
    const item = port.items()[0];
    const available = () => !this.disposed && this.canPump(id) && !this.systemHeads.has(id) && !this.urgentCount.has(id)
      && !this.liveEnvNeedsWait(id) && port.items()[0] === item;
    if (!item || this.preparing.has(id) || !available() || !port.allowed(item)) return;
    const token = Symbol();
    this.preparing.set(id, token);
    try {
      const prepared = await port.prepare(item);
      if (this.preparing.get(id) !== token || prepared === undefined || !available() || !port.allowed(item, prepared) || !available()) return;
      if (!port.persistent) { await port.deliver(item, prepared); return; }
      let claim: DeliveryClaim | false;
      try {
        claim = this.reservePrepared(id, randomUUID(), item, 'prompt', {
          binding: port.binding, recoveryHead: item.heldReason ? item : undefined,
        });
      } catch (cause) {
        throw fault('INTERNAL', '消息投递预留失败，本次未发送，请从队列重试。', {
          cause, retryable: true, detail: { phase: 'delivery-reservation', sent: false, messageId: item.messageId },
        });
      }
      if (!claim) throw fault('CONFLICT', '消息已变更或正在投递');
      this.activeDeliveries.add(claim.attempt);
      try { await port.deliver(item, prepared, claim); }
      finally { this.activeDeliveries.delete(claim.attempt); }
    } finally { if (this.preparing.get(id) === token) this.preparing.delete(id); }
  }

  /** 只接受本机控制流程的显式授权。来源字段本身不代表授权。 */
  async deliverSystemHead<T, R>(sessionId: string, item: EngineQueueItem, options: {
    origin: DeliveryOrigin; ready: (prepared?: T) => boolean;
    prepare: () => Promise<T | undefined>;
    deliverReserved: (prepared: T, claim: DeliveryClaim, batch: EngineQueueItem[]) => Promise<R>;
    binding: string;
  }): Promise<R | undefined> {
    if (!this.canStartSystem()) throw fault('CONFLICT', '正在恢复，请稍后');
    const available = () => !this.disposed && !this.preparing.has(sessionId) && !this.urgentCount.has(sessionId)
      && !this.liveEnvNeedsWait(sessionId) && !this.store.receipts.hasPending(sessionId);
    if (this.systemHeads.has(sessionId) || !available()) return;
    const token = Symbol();
    this.systemHeads.set(sessionId, token);
    let claim: DeliveryClaim | false = false;
    try {
      if (!options.ready() || !available()) return;
      // 只授权准备开始时的完整批次；预留写锁内再核对顺序及原文。
      const batch = options.origin.kind === 'interrupted' ? this.store.pending(sessionId, true) : [];
      const prepared = await options.prepare();
      if (this.systemHeads.get(sessionId) !== token || prepared === undefined || !available() || !options.ready(prepared) || !available()) return;
      claim = this.store.receipts.reserve(sessionId, randomUUID(), [item, ...batch], 'prompt', {
        origin: options.origin, binding: options.binding,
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

  reservePrepared(sessionId: string, attempt: string, item: EngineQueueItem, kind: DeliveryClaim['kind'],
      options: Omit<NonNullable<Parameters<Store['receipts']['reserve']>[4]>, 'registerSteer'> & { steerOnly?: boolean }) {
    if (this.disposed || !this.canPump(sessionId) || this.systemHeads.has(sessionId) || this.liveEnvNeedsWait(sessionId)) return false;
    return this.store.receipts.reserve(sessionId, attempt, [item], kind, options.steerOnly
      ? { ...options, registerSteer: (id, input) => this.store.enqueue(id, input) } : options);
  }
}
