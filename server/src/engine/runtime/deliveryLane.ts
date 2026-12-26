import { randomUUID } from 'node:crypto';
import type { EngineQueueItem } from '@cosyee/shared';
import type { DeliveryClaim, DeliveryOrigin } from './deliveryReceipts.js';
import type { Store } from './store.js';

/** 裸引擎和宿主信箱共用同一个预留通道。运行层不依赖宿主的消息协议。 */
export class DeliveryLane {
  protected readonly activeDeliveries = new Set<string>();
  protected readonly urgentCount = new Map<string, number>();
  protected readonly systemHeads = new Set<string>();
  protected readonly preparing = new Set<string>();
  protected disposed = false;

  constructor(protected readonly store: Store, private readonly wait?: (id: string) => boolean) {}

  dispose() { this.disposed = true; }

  protected liveEnvNeedsWait(id: string) { return this.wait?.(id) ?? false; }

  protected readonly afterSystem = new Map<string, () => void>();

  /** 只接受本机控制流程的显式授权。来源字段本身不代表授权。 */
  async deliverSystemHead<T, R>(sessionId: string, item: EngineQueueItem, options: {
    origin: DeliveryOrigin; batch?: EngineQueueItem[]; ready: (prepared?: T) => boolean;
    prepare: () => Promise<T | undefined>; deliverReserved: (prepared: T, claim: DeliveryClaim) => Promise<R>;
    binding: string;
  }): Promise<R | undefined> {
    const available = () => !this.disposed && !this.preparing.has(sessionId) && !this.urgentCount.has(sessionId)
      && !this.liveEnvNeedsWait(sessionId) && !this.store.receipts.hasPending(sessionId);
    if (this.systemHeads.has(sessionId) || !available()) return;
    this.systemHeads.add(sessionId);
    let claim: DeliveryClaim | false = false;
    try {
      if (!options.ready() || !available()) return;
      const prepared = await options.prepare();
      if (prepared === undefined || !available() || !options.ready(prepared) || !available()) return;
      claim = this.store.receipts.reserve(sessionId, randomUUID(), [item, ...(options.batch ?? [])], 'prompt', {
        origin: options.origin, binding: options.binding,
      });
      if (!claim) return;
      this.activeDeliveries.add(claim.attempt);
      return await options.deliverReserved(prepared, claim);
    } finally {
      if (claim) this.activeDeliveries.delete(claim.attempt);
      this.systemHeads.delete(sessionId);
      const wake = this.afterSystem.get(sessionId);
      this.afterSystem.delete(sessionId);
      wake?.();
    }
  }

  reservePrepared(sessionId: string, attempt: string, item: EngineQueueItem, kind: DeliveryClaim['kind'],
      options: Omit<NonNullable<Parameters<Store['receipts']['reserve']>[4]>, 'registerSteer'> & { steerOnly?: boolean }) {
    if (this.disposed || this.systemHeads.has(sessionId) || this.liveEnvNeedsWait(sessionId)) return false;
    return this.store.receipts.reserve(sessionId, attempt, [item], kind, options.steerOnly
      ? { ...options, registerSteer: (id, input) => this.store.enqueue(id, input) } : options);
  }
}
